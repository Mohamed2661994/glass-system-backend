const pool = require("../db");
const stockWatchdogService = require("../services/stockWatchdog.service");
const {
  getLowStockReorderSummary,
  getLowStockReorderList,
} = require("../services/lowStockReorder.service");
const { getCustomerCanonicalKey } = require("../utils/customer-search");

async function ensureInvoiceItemsCostPriceColumn() {
  // Column cost_price already exists in schema - avoid unnecessary DDL locks/permission errors
  return;
}

function normalizeClearanceMode(raw) {
  const mode = String(raw || "exclude").trim().toLowerCase();
  return mode === "include" || mode === "only" ? mode : "exclude";
}

function getClearanceConditionSql(alias, mode) {
  if (mode === "only") return `COALESCE(${alias}.is_clearance, false) = true`;
  if (mode === "exclude") return `COALESCE(${alias}.is_clearance, false) IS NOT TRUE`;
  return "1=1";
}

let supplierAdjustmentsTableReadyPromise = null;
async function ensureSupplierAdjustmentsTable() {
  if (!supplierAdjustmentsTableReadyPromise) {
    supplierAdjustmentsTableReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS supplier_adjustments (
          id SERIAL PRIMARY KEY,
          branch_id INTEGER NOT NULL,
          supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
          amount NUMERIC(14, 2) NOT NULL,
          adjustment_date DATE NOT NULL DEFAULT CURRENT_DATE,
          settlement_type VARCHAR(50) NOT NULL DEFAULT 'balance_settlement',
          previous_balance_snapshot NUMERIC(14, 2),
          target_balance NUMERIC(14, 2),
          notes TEXT,
          created_by INTEGER,
          created_by_name VARCHAR(255),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_supplier_adjustments_branch_sup
          ON supplier_adjustments (branch_id, supplier_id);
      `);
    })().catch((err) => {
      supplierAdjustmentsTableReadyPromise = null;
      throw err;
    });
  }
  return supplierAdjustmentsTableReadyPromise;
}

let supplierVerificationsTableReadyPromise = null;
async function ensureSupplierVerificationsTable() {
  if (!supplierVerificationsTableReadyPromise) {
    supplierVerificationsTableReadyPromise = pool
      .query(`
        CREATE TABLE IF NOT EXISTS supplier_branch_verifications (
          branch_id INTEGER NOT NULL,
          supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
          is_verified BOOLEAN NOT NULL DEFAULT true,
          verified_by INTEGER,
          verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (branch_id, supplier_id)
        );
      `)
      .catch((err) => {
        supplierVerificationsTableReadyPromise = null;
        throw err;
      });
  }
  return supplierVerificationsTableReadyPromise;
}

function normalizeSupplierSearchArabic(value) {
  return String(value || "")
    .trim()
    .replace(/[-\u2013\u2014]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه");
}

async function computeSupplierBranchBalance(clientOrPool, supplierId, branchId) {
  await ensureSupplierAdjustmentsTable();
  const invWhere = branchId
    ? `supplier_id = $1 AND movement_type = 'purchase' AND is_void IS NOT TRUE AND branch_id = $2`
    : `supplier_id = $1 AND movement_type = 'purchase' AND is_void IS NOT TRUE`;
  const payWhere = branchId
    ? `supplier_id = $1 AND entry_type = 'supplier_payment' AND invoice_id IS NULL AND branch_id = $2`
    : `supplier_id = $1 AND entry_type = 'supplier_payment' AND invoice_id IS NULL`;
  const adjWhere = branchId
    ? `supplier_id = $1 AND branch_id = $2`
    : `supplier_id = $1`;
  const params = branchId ? [supplierId, branchId] : [supplierId];

  const [invRes, payRes, adjRes, openRes] = await Promise.all([
    clientOrPool.query(
      `SELECT COALESCE(SUM(total), 0) AS total_purchases, COALESCE(SUM(paid_amount), 0) AS total_paid_invoices
       FROM invoices WHERE ${invWhere}`,
      params,
    ),
    clientOrPool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_payments
       FROM cash_out WHERE ${payWhere}`,
      params,
    ),
    clientOrPool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_adjustments
       FROM supplier_adjustments WHERE ${adjWhere}`,
      params,
    ),
    clientOrPool.query(
      `SELECT CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM supplier_adjustments sa
                  WHERE sa.supplier_id = invoices.supplier_id
                    AND sa.branch_id = invoices.branch_id
                    AND sa.created_at < (invoices.created_at AT TIME ZONE 'UTC')
                ) THEN 0
                ELSE COALESCE(previous_balance, 0)
              END AS opening_balance
       FROM invoices WHERE ${invWhere}
       ORDER BY invoice_date ASC, id ASC LIMIT 1`,
      params,
    ),
  ]);

  const opening_balance = Number(openRes.rows[0]?.opening_balance || 0);
  const total_purchases = Number(invRes.rows[0]?.total_purchases || 0);
  const total_paid_invoices = Number(invRes.rows[0]?.total_paid_invoices || 0);
  const total_payments = Number(payRes.rows[0]?.total_payments || 0);
  const total_adjustments = Number(adjRes.rows[0]?.total_adjustments || 0);
  const balance_due =
    Math.round(
      (opening_balance +
        total_purchases -
        total_paid_invoices -
        total_payments +
        total_adjustments) *
        100,
    ) / 100;

  return {
    opening_balance,
    total_purchases,
    total_paid_invoices,
    total_payments,
    total_adjustments,
    balance_due,
  };
}

/* ===============================
   📦 تقرير جرد المخزن الشامل
   وارد + منصرف + رصيد حالي
================================ */
exports.getInventorySummary = async (req, res) => {
  try {
    const { warehouse_id } = req.query;

    const result = await pool.query(
      `
    SELECT
      p.id AS product_id,
      p.name AS product_name,
      p.manufacturer AS manufacturer_name,
      w.name AS warehouse_name,
      p.wholesale_package,
      p.retail_package,
      s.variant_id,

      COALESCE(SUM(
        CASE 
          WHEN sm.movement_type IN ('purchase','transfer_in','replace_in','return_sale','inter_branch_in','in','adjustment_in')
          THEN sm.quantity ELSE 0 END
      ), 0) AS total_in,

      COALESCE(SUM(
        CASE 
          WHEN sm.movement_type IN ('sale','transfer_out','replace_out','return_purchase','inter_branch_out','out','adjustment_out')
          THEN sm.quantity ELSE 0 END
      ), 0) AS total_out,

      COALESCE(s.quantity, 0) AS current_stock

    FROM products p
    LEFT JOIN stock s ON s.product_id = p.id
    LEFT JOIN warehouses w ON w.id = s.warehouse_id
    LEFT JOIN stock_movements sm
      ON sm.product_id = p.id
      AND sm.warehouse_id = s.warehouse_id
      AND COALESCE(sm.variant_id, 0) = COALESCE(s.variant_id, 0)

    WHERE p.is_active = true
    ${warehouse_id ? "AND s.warehouse_id = $1" : ""}

    GROUP BY p.id, p.name, p.manufacturer, w.name, p.wholesale_package, p.retail_package, s.quantity, s.variant_id

    HAVING 
      COALESCE(SUM(CASE WHEN sm.movement_type IN ('purchase','transfer_in','replace_in','return_sale','inter_branch_in','in','adjustment_in') THEN sm.quantity ELSE 0 END),0) > 0
      OR COALESCE(SUM(CASE WHEN sm.movement_type IN ('sale','transfer_out','replace_out','return_purchase','inter_branch_out','out','adjustment_out') THEN sm.quantity ELSE 0 END),0) > 0
      OR COALESCE(s.quantity,0) > 0

    ORDER BY p.name
      `,
      warehouse_id ? [warehouse_id] : [],
    );

    // Get all variants to map variant_id → package names
    const variantsRes = await pool.query(
      `SELECT id, product_id, wholesale_package, retail_package FROM product_variants ORDER BY id`,
    );
    const variantsById = {};
    for (const v of variantsRes.rows) {
      variantsById[v.id] = v;
    }

    // Build rows with package_name based on variant_id
    const rows = result.rows.map((row) => {
      const vid = Number(row.variant_id) || 0;
      let pkgLabel;
      if (vid === 0) {
        pkgLabel =
          [row.wholesale_package, row.retail_package]
            .filter(Boolean)
            .join(" / ") || "-";
      } else {
        const v = variantsById[vid];
        pkgLabel = v
          ? [v.wholesale_package, v.retail_package].filter(Boolean).join(" / ")
          : "-";
      }
      return { ...row, package_name: pkgLabel };
    });

    res.json(rows);
  } catch (err) {
    console.error("INVENTORY SUMMARY ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

/* ===============================
   🔄 تقرير حركة صنف
================================ */
exports.getProductMovement = async (req, res) => {
  try {
    const { product_id, product_name, warehouse_id, from, to, party_name } =
      req.query;

    if (!product_id && !product_name) {
      return res
        .status(400)
        .json({ error: "product_id أو product_name مطلوب" });
    }

    const baseConditions = [];
    const baseValues = [];
    let idx = 1;

    if (product_id) {
      baseConditions.push(`sm.product_id = $${idx++}`);
      baseValues.push(Number(product_id));
    } else {
      baseConditions.push(`LOWER(p.name) LIKE LOWER($${idx++})`);
      baseValues.push(`%${product_name}%`);
    }

    // 🏬 فلترة المخزن في الـ base CTE لضمان حساب الرصيد التراكمي لكل مخزن بدقة تامة
    if (warehouse_id) {
      baseConditions.push(`sm.warehouse_id = $${idx++}`);
      baseValues.push(Number(warehouse_id));
    }

    const outerConditions = [];
    const outerValues = [...baseValues];

    // 📅 من تاريخ (تطبق بعد حساب الرصيد التراكمي التاريخي اللحظي)
    if (from) {
      outerConditions.push(`DATE(fm.created_at) >= $${idx++}`);
      outerValues.push(from);
    }

    // 📅 إلى تاريخ
    if (to) {
      outerConditions.push(`DATE(fm.created_at) <= $${idx++}`);
      outerValues.push(to);
    }

    // 👤 فلترة باسم العميل / المورد
    if (party_name) {
      outerConditions.push(`LOWER(i.customer_name) LIKE LOWER($${idx++})`);
      outerValues.push(`%${party_name}%`);
    }

    const whereClause =
      outerConditions.length > 0 ? `WHERE ${outerConditions.join(" AND ")}` : "";

    const result = await pool.query(
      `
      WITH full_movements AS (
        SELECT
          sm.id,
          sm.created_at,
          sm.product_id,
          sm.warehouse_id,
          sm.movement_type,
          sm.quantity,
          sm.note,
          sm.invoice_id,
          sm.variant_id,
          sm.created_by,
          sm.created_by_name,
          w.name AS warehouse_name,
          p.name AS product_name,
          p.manufacturer AS manufacturer_name,
          p.wholesale_package,
          p.retail_package,
          SUM(
            CASE
              WHEN sm.movement_type IN ('purchase', 'transfer_in', 'replace_in', 'return_sale', 'initial_stock', 'adjustment_add', 'in') THEN sm.quantity
              WHEN sm.movement_type IN ('sale', 'transfer_out', 'return_purchase', 'replace_out', 'adjustment_sub', 'out') THEN -sm.quantity
              ELSE 0
            END
          ) OVER (
            PARTITION BY sm.warehouse_id, sm.variant_id
            ORDER BY sm.created_at ASC, sm.id ASC
          ) AS balance_after
        FROM stock_movements sm
        JOIN products p ON p.id = sm.product_id
        JOIN warehouses w ON w.id = sm.warehouse_id
        WHERE ${baseConditions.join(" AND ")}
      )
      SELECT
        fm.id,
        fm.created_at,
        fm.product_name,
        fm.manufacturer_name,
        fm.warehouse_name,
        fm.movement_type,
        fm.quantity,
        fm.balance_after,
        (fm.balance_after - (
          CASE
            WHEN fm.movement_type IN ('purchase', 'transfer_in', 'replace_in', 'return_sale', 'initial_stock', 'adjustment_add', 'in') THEN fm.quantity
            WHEN fm.movement_type IN ('sale', 'transfer_out', 'return_purchase', 'replace_out', 'adjustment_sub', 'out') THEN -fm.quantity
            ELSE 0
          END
        )) AS balance_before,
        fm.note,
        fm.invoice_id,
        fm.variant_id,
        COALESCE(fm.created_by_name, i.created_by_name, 'النظام') AS created_by_name,

        -- اسم العميل أو المورد من الفاتورة
        i.customer_name AS party_name,

        -- نوع الفاتورة (بيع / شراء)
        i.invoice_type,

        -- نوع الحركة من الفاتورة (sale / purchase)
        i.movement_type AS invoice_movement_type,

        -- العبوة: من الفاتورة أو من العبوة الفرعية أو من المنتج الأساسي
        COALESCE(
          ii.package,
          CASE WHEN fm.variant_id > 0 THEN pv.wholesale_package END,
          fm.wholesale_package
        ) AS package_name

      FROM full_movements fm
      LEFT JOIN invoices i ON i.id = fm.invoice_id
      LEFT JOIN invoice_items ii ON ii.invoice_id = fm.invoice_id AND ii.product_id = fm.product_id AND ii.variant_id = fm.variant_id
      LEFT JOIN product_variants pv ON pv.id = fm.variant_id

      ${whereClause}
      ORDER BY fm.created_at ASC, fm.id ASC
      `,
      outerValues,
    );

    res.json(result.rows);
  } catch (err) {
    console.error("PRODUCT MOVEMENT ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

// 📦 Stock In-Memory Cache (LRU/TTL pattern with instant real-time invalidation)
const productStockCache = new Map();
const PRODUCT_STOCK_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes max TTL (invalidated instantly on any mutations)

function getStockCacheKey(productId, warehouseId) {
  return `${productId}:${warehouseId || "all"}`;
}

function invalidateProductStockCache(productId = null) {
  if (productId) {
    const pStr = String(productId);
    for (const key of productStockCache.keys()) {
      if (key.startsWith(`${pStr}:`)) {
        productStockCache.delete(key);
      }
    }
  } else {
    productStockCache.clear();
  }
}

exports.invalidateProductStockCache = invalidateProductStockCache;

exports.getProductCurrentStock = async (req, res) => {
  try {
    const { product_id, warehouse_id } = req.query;

    if (!product_id) {
      return res.status(400).json({ error: "product_id مطلوب" });
    }

    const cacheKey = getStockCacheKey(product_id, warehouse_id);
    const cached = productStockCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < PRODUCT_STOCK_CACHE_TTL_MS) {
      res.setHeader("X-Stock-Cache", "HIT");
      return res.json(cached.data);
    }

    let where = `WHERE s.product_id IN (
      SELECT id FROM products 
      WHERE id = $1 
         OR retail_master_product_id = $1 
         OR id = (SELECT retail_master_product_id FROM products WHERE id = $1 AND retail_master_product_id IS NOT NULL)
    )`;
    const values = [product_id];

    if (warehouse_id) {
      where += " AND s.warehouse_id = $2";
      values.push(warehouse_id);
    }

    const result = await pool.query(
      `
      SELECT
        w.id AS warehouse_id,
        w.name AS warehouse_name,
        s.variant_id,
        COALESCE(SUM(s.quantity), 0) AS current_stock,
        p.wholesale_package,
        p.retail_package
      FROM stock s
      JOIN warehouses w ON w.id = s.warehouse_id
      JOIN products p ON p.id = s.product_id
      ${where}
      GROUP BY w.id, w.name, s.variant_id, p.wholesale_package, p.retail_package
      ORDER BY w.id, s.variant_id
      `,
      values,
    );

    // ⚡ Optimization: Only fetch variants that exist in the stock rows for this product
    const variantIds = result.rows
      .map((row) => Number(row.variant_id) || 0)
      .filter((id) => id > 0);

    const variantsById = {};
    if (variantIds.length > 0) {
      const variantsRes = await pool.query(
        `SELECT id, product_id, wholesale_package, retail_package 
         FROM product_variants 
         WHERE id = ANY($1) 
         ORDER BY id`,
        [variantIds],
      );
      for (const v of variantsRes.rows) {
        variantsById[v.id] = v;
      }
    }

    const rows = result.rows.map((row) => {
      const vid = Number(row.variant_id) || 0;
      const isRetailWarehouse = Number(row.warehouse_id) === 1;
      let pkgLabel;
      if (vid === 0) {
        pkgLabel = isRetailWarehouse
          ? (row.retail_package || "قطاعي")
          : (row.wholesale_package || "جملة");
      } else {
        const v = variantsById[vid];
        pkgLabel = isRetailWarehouse
          ? (v?.retail_package || row.retail_package || "قطاعي")
          : (v?.wholesale_package || row.wholesale_package || "جملة");
      }

      return {
        ...row,
        current_stock: Number(row.current_stock || 0),
        package_name: pkgLabel,
      };
    });

    const totalCurrentStock = rows.reduce(
      (sum, row) => sum + Number(row.current_stock || 0),
      0,
    );

    const payload = {
      product_id: Number(product_id),
      total_current_stock: totalCurrentStock,
      rows,
    };

    // Store in cache (keep max 2000 entries)
    if (productStockCache.size > 2000) {
      const oldestKey = productStockCache.keys().next().value;
      productStockCache.delete(oldestKey);
    }
    productStockCache.set(cacheKey, {
      data: payload,
      timestamp: Date.now(),
    });

    res.setHeader("X-Stock-Cache", "MISS");
    res.json(payload);
  } catch (err) {
    console.error("PRODUCT CURRENT STOCK ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* ===============================
   ⚠️ تقرير نقص المخزون
================================ */
exports.getLowStock = async (req, res) => {
  try {
    const { limit_quantity = 5, warehouse_id } = req.query;

    let where = "WHERE s.quantity <= $1 AND p.is_active = true";
    let values = [limit_quantity];
    let index = 2;

    if (warehouse_id) {
      where += ` AND s.warehouse_id = $${index++}`;
      values.push(warehouse_id);
      if (Number(warehouse_id) === 1) {
        where += ` AND p.retail_master_product_id IS NULL`;
      }
    } else {
      where += ` AND NOT (s.warehouse_id = 1 AND p.retail_master_product_id IS NOT NULL)`;
    }

    const result = await pool.query(
      `
      SELECT
        p.id AS product_id,
        p.name AS product_name,
        p.manufacturer AS manufacturer_name,
        w.name AS warehouse_name,
        s.quantity AS current_stock,
        s.variant_id,
        p.wholesale_package,
        p.retail_package
      FROM stock s
      JOIN products p ON p.id = s.product_id
      JOIN warehouses w ON w.id = s.warehouse_id
      ${where}
      ORDER BY CASE WHEN s.quantity <= 0 THEN 1 ELSE 0 END, s.quantity ASC
      `,
      values,
    );

    // Get all variants to map variant_id → package names
    const variantsRes = await pool.query(
      `SELECT id, product_id, wholesale_package, retail_package FROM product_variants ORDER BY id`,
    );
    const variantsById = {};
    for (const v of variantsRes.rows) {
      variantsById[v.id] = v;
    }

    const rows = result.rows.map((row) => {
      const vid = Number(row.variant_id) || 0;
      let pkgLabel;
      if (vid === 0) {
        pkgLabel =
          [row.wholesale_package, row.retail_package]
            .filter(Boolean)
            .join(" / ") || "-";
      } else {
        const v = variantsById[vid];
        pkgLabel = v
          ? [v.wholesale_package, v.retail_package].filter(Boolean).join(" / ")
          : "-";
      }
      return { ...row, package_name: pkgLabel };
    });

    res.json(rows);
  } catch (err) {
    console.error("LOW STOCK ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

/* ===============================
   ⚡ عدد نواقص طلب التحويل (سريع ومجمع للوحة التحكم)
================================ */
exports.getLowStockReorderCount = async (req, res) => {
  try {
    const summary = await getLowStockReorderSummary(pool);
    res.json(summary);
  } catch (err) {
    console.error("LOW STOCK REORDER COUNT ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

/* ===============================
   ⚡ بنود تقرير طلب التحويل فائق السرعة (مجمعة ومحسوبة مباشرة من السيرفر)
================================ */
exports.getLowStockReorderItems = async (req, res) => {
  try {
    const rows = await getLowStockReorderList(pool);
    res.json(rows);
  } catch (err) {
    console.error("LOW STOCK REORDER ITEMS ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

/* ===============================
   ⚠️ أصناف سالبة (كمية < 0)
   — يحسب الرصيد الفعلي من حركات المخزون
================================ */
exports.getNegativeStock = async (req, res) => {
  try {
    const { warehouse_id } = req.query;

    let warehouseFilter = "";
    let values = [];
    let index = 1;

    if (warehouse_id) {
      warehouseFilter = `AND sm.warehouse_id = $${index++}`;
      values.push(warehouse_id);
    }

    const result = await pool.query(
      `
      SELECT
        p.id AS product_id,
        p.name AS product_name,
        p.barcode,
        p.manufacturer AS manufacturer_name,
        w.name AS warehouse_name,
        COALESCE(SUM(sm.quantity), 0) AS current_stock,
        sm.variant_id,
        p.wholesale_package,
        p.retail_package
      FROM stock_movements sm
      JOIN products p ON p.id = sm.product_id
      JOIN warehouses w ON w.id = sm.warehouse_id
      WHERE p.is_active = true ${warehouseFilter}
      GROUP BY p.id, p.name, p.barcode, p.manufacturer, w.id, w.name,
               sm.variant_id, p.wholesale_package, p.retail_package
      HAVING COALESCE(SUM(sm.quantity), 0) < 0
      ORDER BY COALESCE(SUM(sm.quantity), 0) ASC
      `,
      values,
    );

    // Get all variants to map variant_id -> package names
    const variantsRes = await pool.query(
      `SELECT id, product_id, wholesale_package, retail_package FROM product_variants ORDER BY id`,
    );
    const variantsById = {};
    for (const v of variantsRes.rows) {
      variantsById[v.id] = v;
    }

    const rows = result.rows.map((row) => {
      const vid = Number(row.variant_id) || 0;
      let pkgLabel;
      if (vid === 0) {
        pkgLabel =
          [row.wholesale_package, row.retail_package]
            .filter(Boolean)
            .join(" / ") || "-";
      } else {
        const v = variantsById[vid];
        pkgLabel = v
          ? [v.wholesale_package, v.retail_package].filter(Boolean).join(" / ")
          : "-";
      }
      return { ...row, package_name: pkgLabel };
    });

    res.json(rows);
  } catch (err) {
    console.error("NEGATIVE STOCK ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

/* ===============================
   💰 قيمة المخزون
================================ */
exports.getInventoryValue = async (req, res) => {
  try {
    const { warehouse_id, as_of_date, date } = req.query;
    const targetDate = (as_of_date || date || "").trim();
    const isHistorical = /^\d{4}-\d{2}-\d{2}$/.test(targetDate);

    let result;
    if (isHistorical) {
      let cteConditions = [
        "(sm.created_at AT TIME ZONE 'Africa/Cairo')::date <= $1::date",
      ];
      let values = [targetDate];
      let idx = 2;

      if (warehouse_id) {
        cteConditions.push(`sm.warehouse_id = $${idx++}`);
        values.push(warehouse_id);
      }

      result = await pool.query(
        `
        WITH hist_stock AS (
          SELECT
            sm.warehouse_id,
            sm.product_id,
            SUM(
              CASE 
                WHEN sm.movement_type IN ('purchase', 'transfer_in', 'replace_in', 'return_sale', 'inter_branch_in', 'in', 'adjustment_in') THEN sm.quantity
                WHEN sm.movement_type IN ('sale', 'transfer_out', 'replace_out', 'return_purchase', 'inter_branch_out', 'out', 'adjustment_out') THEN -sm.quantity
                ELSE 0
              END
            ) AS quantity
          FROM stock_movements sm
          WHERE ${cteConditions.join(" AND ")}
          GROUP BY sm.warehouse_id, sm.product_id
          HAVING SUM(
            CASE 
              WHEN sm.movement_type IN ('purchase', 'transfer_in', 'replace_in', 'return_sale', 'inter_branch_in', 'in', 'adjustment_in') THEN sm.quantity
              WHEN sm.movement_type IN ('sale', 'transfer_out', 'replace_out', 'return_purchase', 'inter_branch_out', 'out', 'adjustment_out') THEN -sm.quantity
              ELSE 0
            END
          ) > 0
        )
        SELECT
          w.id AS warehouse_id,
          w.name AS warehouse_name,
          COUNT(DISTINCT hs.product_id) AS total_products,
          SUM(hs.quantity) AS total_quantity,
          SUM(hs.quantity * CASE WHEN w.id = 1 THEN p.retail_purchase_price ELSE p.purchase_price END) AS total_value
        FROM hist_stock hs
        JOIN products p ON p.id = hs.product_id
        JOIN warehouses w ON w.id = hs.warehouse_id
        WHERE p.is_active = true
        GROUP BY w.id, w.name
        ORDER BY total_value DESC
        `,
        values,
      );
    } else {
      let where = "";
      let values = [];

      if (warehouse_id) {
        where = "WHERE w.id = $1";
        values.push(warehouse_id);
      }

      result = await pool.query(
        `
        SELECT
          w.id AS warehouse_id,
          w.name AS warehouse_name,

          COUNT(DISTINCT s.product_id) AS total_products,   -- 🆕 عدد الأصناف
          SUM(s.quantity) AS total_quantity,                -- 🆕 إجمالي الكمية

          SUM(s.quantity * CASE WHEN w.id = 1 THEN p.retail_purchase_price ELSE p.purchase_price END) AS total_value -- 💰 قيمة المخزون

        FROM stock s
        JOIN products p ON p.id = s.product_id
        JOIN warehouses w ON w.id = s.warehouse_id

        ${where}

        GROUP BY w.id, w.name
        ORDER BY total_value DESC
        `,
        values,
      );
    }

    res.json(result.rows);
  } catch (err) {
    console.error("INVENTORY VALUE ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

exports.getInventoryDetails = async (req, res) => {
  try {
    const { warehouse_id, manufacturer, as_of_date, date } = req.query;
    const targetDate = (as_of_date || date || "").trim();
    const isHistorical = /^\d{4}-\d{2}-\d{2}$/.test(targetDate);

    let result;

    if (isHistorical) {
      let cteConditions = [
        "(sm.created_at AT TIME ZONE 'Africa/Cairo')::date <= $1::date",
      ];
      let values = [targetDate];
      let idx = 2;

      if (warehouse_id) {
        cteConditions.push(`sm.warehouse_id = $${idx++}`);
        values.push(warehouse_id);
      }

      let outerConditions = ["p.is_active = true"];
      if (manufacturer) {
        outerConditions.push(`LOWER(TRIM(p.manufacturer)) = $${idx++}`);
        values.push(manufacturer);
      }

      const histQuery = `
        WITH hist_stock AS (
          SELECT
            sm.warehouse_id,
            sm.product_id,
            COALESCE(sm.variant_id, 0) AS variant_id,
            SUM(
              CASE 
                WHEN sm.movement_type IN ('purchase', 'transfer_in', 'replace_in', 'return_sale', 'inter_branch_in', 'in', 'adjustment_in') THEN sm.quantity
                WHEN sm.movement_type IN ('sale', 'transfer_out', 'replace_out', 'return_purchase', 'inter_branch_out', 'out', 'adjustment_out') THEN -sm.quantity
                ELSE 0
              END
            ) AS quantity
          FROM stock_movements sm
          WHERE ${cteConditions.join(" AND ")}
          GROUP BY sm.warehouse_id, sm.product_id, sm.variant_id
          HAVING SUM(
            CASE 
              WHEN sm.movement_type IN ('purchase', 'transfer_in', 'replace_in', 'return_sale', 'inter_branch_in', 'in', 'adjustment_in') THEN sm.quantity
              WHEN sm.movement_type IN ('sale', 'transfer_out', 'replace_out', 'return_purchase', 'inter_branch_out', 'out', 'adjustment_out') THEN -sm.quantity
              ELSE 0
            END
          ) > 0
        )
        SELECT
          p.id AS product_id,
          p.name AS product_name,
          p.manufacturer,
          hs.quantity,
          hs.variant_id,
          p.purchase_price,
          p.retail_purchase_price,
          p.wholesale_package,
          p.retail_package,
          (hs.quantity * CASE WHEN w.id = 1 THEN p.retail_purchase_price ELSE p.purchase_price END) AS total_value,
          w.id AS warehouse_id,
          w.name AS warehouse_name
        FROM hist_stock hs
        JOIN products p ON p.id = hs.product_id
        JOIN warehouses w ON w.id = hs.warehouse_id
        WHERE ${outerConditions.join(" AND ")}
        ORDER BY w.name, p.name
      `;

      result = await pool.query(histQuery, values);
    } else {
      let conditions = ["s.quantity > 0"];
      let values = [];
      let idx = 1;

      if (warehouse_id) {
        conditions.push(`w.id = $${idx++}`);
        values.push(warehouse_id);
      }

      if (manufacturer) {
        conditions.push(`LOWER(TRIM(p.manufacturer)) = $${idx++}`);
        values.push(manufacturer);
      }

      const where = `WHERE ${conditions.join(" AND ")}`;

      result = await pool.query(
        `
        SELECT
          p.id AS product_id,
          p.name AS product_name,
          p.manufacturer,
          s.quantity,
          s.variant_id,
          p.purchase_price,
          p.retail_purchase_price,
          p.wholesale_package,
          p.retail_package,
          (s.quantity * CASE WHEN w.id = 1 THEN p.retail_purchase_price ELSE p.purchase_price END) AS total_value,
          w.id AS warehouse_id,
          w.name AS warehouse_name
        FROM stock s
        JOIN products p ON p.id = s.product_id
        JOIN warehouses w ON w.id = s.warehouse_id
        ${where}
        ORDER BY w.name, p.name
        `,
        values,
      );
    }

    // Get all variants to map variant_id → package + purchase_price
    const variantsRes = await pool.query(
      `SELECT id, product_id, wholesale_package, retail_package, purchase_price, retail_purchase_price FROM product_variants ORDER BY id`,
    );
    const variantsById = {};
    for (const v of variantsRes.rows) {
      variantsById[v.id] = v;
    }

    const rows = result.rows.map((row) => {
      const vid = Number(row.variant_id) || 0;
      let pkgLabel;
      let purchasePrice =
        row.warehouse_id === 1 ? row.retail_purchase_price : row.purchase_price;
      if (vid === 0) {
        pkgLabel =
          [row.wholesale_package, row.retail_package]
            .filter(Boolean)
            .join(" / ") || "-";
      } else {
        const v = variantsById[vid];
        if (v) {
          pkgLabel =
            [v.wholesale_package, v.retail_package]
              .filter(Boolean)
              .join(" / ") || "-";
          purchasePrice =
            row.warehouse_id === 1 ? v.retail_purchase_price : v.purchase_price;
        } else {
          pkgLabel = "-";
        }
      }
      return {
        ...row,
        package_name: pkgLabel,
        purchase_price: purchasePrice,
        total_value: row.quantity * Number(purchasePrice),
      };
    });

    res.json(rows);
  } catch (err) {
    console.error("INVENTORY DETAILS ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

exports.getManufacturers = async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT DISTINCT TRIM(LOWER(manufacturer)) AS manufacturer
      FROM products
      WHERE manufacturer IS NOT NULL AND TRIM(manufacturer) <> ''
      ORDER BY manufacturer ASC
    `);

    res.json(result.rows);
  } catch (err) {
    console.error("MANUFACTURERS ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

exports.getAllProducts = async (req, res) => {
  try {
    const { search, manufacturer, limit = 50 } = req.query;
    const normalizedSearch = String(search || "").trim();
    const normalizedManufacturer = String(manufacturer || "")
      .trim()
      .toLowerCase();
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));

    if (!normalizedSearch && !normalizedManufacturer) {
      return res.json([]);
    }

    const values = [];
    const conditions = [];
    let paramIdx = 1;

    if (normalizedSearch) {
      values.push(`%${normalizedSearch}%`);
      conditions.push(
        `(p.name ILIKE $${paramIdx} OR COALESCE(p.manufacturer, '') ILIKE $${paramIdx} OR COALESCE(p.barcode, '') ILIKE $${paramIdx} OR CAST(p.id AS TEXT) ILIKE $${paramIdx})`,
      );
      paramIdx++;
    }

    if (normalizedManufacturer) {
      values.push(`${normalizedManufacturer}`);
      conditions.push(
        `LOWER(TRIM(COALESCE(p.manufacturer, ''))) = $${paramIdx}`,
      );
      paramIdx++;
    }

    values.push(safeLimit);

    const result = await pool.query(
      `
      WITH first_purchase AS (
        SELECT
          ii.product_id,
          MIN(COALESCE(i.invoice_date::date, i.created_at::date)) AS first_purchase_date
        FROM invoice_items ii
        JOIN invoices i ON i.id = ii.invoice_id
        WHERE i.movement_type = 'purchase'
          AND i.is_void IS NOT TRUE
          AND COALESCE(ii.is_return, false) IS NOT TRUE
        GROUP BY ii.product_id
      )
      SELECT
        p.id,
        p.name,
        p.manufacturer,
        fp.first_purchase_date AS created_at
      FROM products p
      LEFT JOIN first_purchase fp ON fp.product_id = p.id
      WHERE ${conditions.join(" AND ")}
      ORDER BY p.name ASC
      LIMIT $${paramIdx}
      `,
      values,
    );

    res.json(result.rows);
  } catch (err) {
    console.error("GET PRODUCTS ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
};

exports.getProductSalesProfit = async (req, res) => {
  try {
    await ensureInvoiceItemsCostPriceColumn();

    const { product_ids, branch_id, invoice_type, date_from, date_to, clearance_mode } =
      req.query;
    const clearanceMode = normalizeClearanceMode(clearance_mode);
    const clearanceFilterSql = getClearanceConditionSql("spr", clearanceMode);

    const parsedProductIds = String(product_ids || "")
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isInteger(value) && value > 0);

    if (parsedProductIds.length === 0) {
      return res.status(400).json({ error: "product_ids مطلوبة" });
    }

    const values = [parsedProductIds];
    const invoiceConditions = [
      "i.movement_type = 'sale'",
      "i.is_void IS NOT TRUE",
    ];
    let idx = 2;

    if (branch_id) {
      invoiceConditions.push(`i.branch_id = $${idx++}`);
      values.push(Number(branch_id));
    }

    if (invoice_type) {
      invoiceConditions.push(`i.invoice_type = $${idx++}`);
      values.push(invoice_type);
    }

    if (date_from) {
      invoiceConditions.push(
        `COALESCE(i.invoice_date::date, i.created_at::date) >= $${idx++}::date`,
      );
      values.push(date_from);
    }

    if (date_to) {
      invoiceConditions.push(
        `COALESCE(i.invoice_date::date, i.created_at::date) <= $${idx++}::date`,
      );
      values.push(date_to);
    }

    const selectionStartDateParam = `$${idx++}`;
    values.push(date_from || null);

    const result = await pool.query(
      `
      WITH first_purchase AS (
        SELECT
          ii.product_id,
          MIN(COALESCE(i.invoice_date::date, i.created_at::date)) AS first_purchase_date
        FROM invoice_items ii
        JOIN invoices i ON i.id = ii.invoice_id
        WHERE i.movement_type = 'purchase'
          AND i.is_void IS NOT TRUE
          AND COALESCE(ii.is_return, false) IS NOT TRUE
        GROUP BY ii.product_id
      ),
      selected_products AS (
        SELECT
          p.id AS product_id,
          p.name AS product_name,
          COALESCE(NULLIF(TRIM(p.manufacturer), ''), 'بدون مصنع') AS manufacturer_name,
          COALESCE(p.is_clearance, false) AS is_clearance,
          fp.first_purchase_date AS product_created_at
        FROM products p
        LEFT JOIN first_purchase fp ON fp.product_id = p.id
        WHERE p.id = ANY($1::int[])
      ),
      invoice_scope AS (
        SELECT
          i.id AS invoice_id,
          i.branch_id,
          i.invoice_type,
          COALESCE(i.invoice_date::date, i.created_at::date) AS invoice_date,
          COALESCE(i.total, 0) AS invoice_total,
          COALESCE(i.apply_items_discount, true) AS apply_items_discount
        FROM invoices i
        WHERE ${invoiceConditions.join(" AND ")}
      ),
      selected_invoice_ids AS (
        SELECT DISTINCT ii.invoice_id
        FROM invoice_items ii
        JOIN selected_products sp ON sp.product_id = ii.product_id
        JOIN invoice_scope inv ON inv.invoice_id = ii.invoice_id
      ),
      invoice_items_scoped AS (
        SELECT
          ii.invoice_id,
          ii.product_id,
          COALESCE(ii.is_clearance, false) AS is_clearance,
          inv.branch_id,
          inv.invoice_type,
          inv.invoice_date,
          inv.invoice_total,
          CASE
            WHEN COALESCE(inv.apply_items_discount, true) = false THEN
              CASE
                WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
                ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
              END
            ELSE
              CASE
                WHEN COALESCE(ii.is_return, false)
                  THEN -COALESCE(
                    ii.total,
                    COALESCE(ii.quantity, 0)
                      * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))
                  )
                ELSE COALESCE(
                  ii.total,
                  COALESCE(ii.quantity, 0)
                    * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))
                )
              END
          END AS signed_item_total,
          CASE
            WHEN COALESCE(ii.is_return, false)
              THEN -COALESCE(ii.quantity, 0)
            ELSE COALESCE(ii.quantity, 0)
          END AS signed_quantity,
          CASE
            WHEN COALESCE(ii.is_return, false)
              THEN -(
                COALESCE(ii.quantity, 0)
                * COALESCE(
                    ii.cost_price,
                    CASE
                      WHEN inv.invoice_type = 'retail'
                        THEN COALESCE(p.retail_purchase_price, p.purchase_price, 0)
                      ELSE COALESCE(p.purchase_price, 0)
                    END
                  )
              )
            ELSE COALESCE(ii.quantity, 0)
              * COALESCE(
                  ii.cost_price,
                  CASE
                    WHEN inv.invoice_type = 'retail'
                      THEN COALESCE(p.retail_purchase_price, p.purchase_price, 0)
                    ELSE COALESCE(p.purchase_price, 0)
                  END
                )
          END AS total_cost,
          SUM(
            CASE
              WHEN COALESCE(inv.apply_items_discount, true) = false THEN
                CASE
                  WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
                  ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
                END
              ELSE
                CASE
                  WHEN COALESCE(ii.is_return, false)
                    THEN -COALESCE(
                      ii.total,
                      COALESCE(ii.quantity, 0)
                        * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))
                    )
                  ELSE COALESCE(
                    ii.total,
                    COALESCE(ii.quantity, 0)
                      * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))
                  )
                END
            END
          ) OVER (PARTITION BY ii.invoice_id) AS invoice_items_total
        FROM invoice_scope inv
        JOIN selected_invoice_ids sii ON sii.invoice_id = inv.invoice_id
        JOIN invoice_items ii ON ii.invoice_id = inv.invoice_id
        JOIN products p ON p.id = ii.product_id
      ),
      selected_profit_rows AS (
        SELECT
          sp.product_id,
          sp.product_name,
          sp.manufacturer_name,
          sp.is_clearance AS product_is_clearance,
          sp.product_created_at,
          iis.invoice_id,
          iis.invoice_date,
          COALESCE(iis.is_clearance, false) AS is_clearance,
          iis.signed_quantity,
          CASE
            WHEN iis.invoice_items_total = 0 THEN iis.signed_item_total
            ELSE iis.signed_item_total
              - (
                  (iis.invoice_items_total - iis.invoice_total)
                  * (iis.signed_item_total / iis.invoice_items_total)
                )
          END AS sales_total_after_discount,
          iis.total_cost
        FROM selected_products sp
        LEFT JOIN invoice_items_scoped iis ON iis.product_id = sp.product_id
        WHERE iis.invoice_id IS NULL
          OR iis.invoice_date >= COALESCE(
            ${selectionStartDateParam}::date,
            sp.product_created_at,
            iis.invoice_date
          )
      ),
      aggregated_profit AS (
        SELECT
          spr.product_id,
          COUNT(DISTINCT spr.invoice_id) FILTER (
            WHERE spr.invoice_id IS NOT NULL AND ${clearanceFilterSql}
          ) AS invoices_count,
          MIN(spr.invoice_date) FILTER (WHERE ${clearanceFilterSql}) AS first_sale_date,
          MAX(spr.invoice_date) FILTER (WHERE ${clearanceFilterSql}) AS last_sale_date,
          COALESCE(SUM(spr.signed_quantity) FILTER (WHERE ${clearanceFilterSql}), 0) AS sold_quantity,
          COALESCE(SUM(spr.sales_total_after_discount) FILTER (WHERE ${clearanceFilterSql}), 0) AS sales_total_after_discount,
          COALESCE(SUM(spr.total_cost) FILTER (WHERE ${clearanceFilterSql}), 0) AS total_cost,
          COALESCE(SUM(spr.signed_quantity) FILTER (WHERE spr.is_clearance = true), 0) AS clearance_sold_quantity,
          COALESCE(SUM(spr.sales_total_after_discount) FILTER (WHERE spr.is_clearance = true), 0) AS clearance_sales_total
        FROM selected_profit_rows spr
        GROUP BY spr.product_id
      )
      SELECT
        sp.product_id,
        sp.product_name,
        sp.manufacturer_name,
        sp.is_clearance,
        sp.product_created_at,
        COALESCE(ap.invoices_count, 0) AS invoices_count,
        ap.first_sale_date,
        ap.last_sale_date,
        COALESCE(ap.sold_quantity, 0) AS sold_quantity,
        COALESCE(ap.sales_total_after_discount, 0) AS sales_total_after_discount,
        COALESCE(ap.total_cost, 0) AS total_cost,
        COALESCE(ap.clearance_sold_quantity, 0) AS clearance_sold_quantity,
        COALESCE(ap.clearance_sales_total, 0) AS clearance_sales_total
      FROM selected_products sp
      LEFT JOIN aggregated_profit ap ON ap.product_id = sp.product_id
      ORDER BY sp.product_name ASC
      `,
      values,
    );

    const rows = result.rows.map((row) => {
      const salesTotal = Number(row.sales_total_after_discount || 0);
      const totalCost = Number(row.total_cost || 0);
      const netProfit = salesTotal - totalCost;

      return {
        product_id: Number(row.product_id),
        product_name: row.product_name,
        manufacturer_name: row.manufacturer_name,
        is_clearance: Boolean(row.is_clearance),
        product_created_at: row.product_created_at,
        invoices_count: Number(row.invoices_count || 0),
        first_sale_date: row.first_sale_date,
        last_sale_date: row.last_sale_date,
        sold_quantity: Number(row.sold_quantity || 0),
        sales_total_after_discount: Math.round(salesTotal * 100) / 100,
        total_cost: Math.round(totalCost * 100) / 100,
        net_profit: Math.round(netProfit * 100) / 100,
        clearance_sold_quantity: Number(row.clearance_sold_quantity || 0),
        clearance_sales_total: Math.round(Number(row.clearance_sales_total || 0) * 100) / 100,
      };
    });

    res.json(rows);
  } catch (err) {
    console.error("PRODUCT SALES PROFIT ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* =========================================================
   👥 كشف وأرصدة العملاء - Customer Balances (High-Performance Engine)
   ========================================================= */

const customerBalancesCache = new Map();
const CUSTOMER_BALANCES_CACHE_TTL = 120 * 1000; // 2 minutes in RAM

exports.invalidateCustomerBalancesCache = () => {
  customerBalancesCache.clear();
};

const normalizeArabic = (text) => {
  if (!text) return "";
  return text
    .toString()
    .trim()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[\u064B-\u065F]/g, "");
};

const getCustomerLookupKey = (value) => getCustomerCanonicalKey(value);

const sqlCustomerCanonicalExpr = (col) =>
  `lower(regexp_replace(translate(BTRIM(COALESCE(${col}, '')), 'أإآٱىئؤة', 'ااااييوه'), '[[:space:]/\\\\\\-_,.()ًٌٍَُِّْـ]+', '', 'g'))`;

const toNumber = (v) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const BALANCE_EPSILON = 0.01;
const balancesMatch = (a, b) => Math.abs(toNumber(a) - toNumber(b)) <= BALANCE_EPSILON;

exports.getCustomerBalances = async (req, res) => {
  try {
    const { from, to, customer_name, warehouse_id, show_all, market_only } = req.query;

    const cacheKey = `${warehouse_id || "all"}_${from || ""}_${to || ""}_${customer_name || ""}_${show_all ? "1" : "0"}_${market_only ? "1" : "0"}`;
    const cached = customerBalancesCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CUSTOMER_BALANCES_CACHE_TTL) {
      res.setHeader("X-Balances-Cache", "HIT");
      return res.json(cached.data);
    }

    let invConditions = ["movement_type = 'sale'", "is_void IS NOT TRUE"];
    let cashConditions = ["source_type = 'customer_payment'"];
    let invParams = [];
    let cashParams = [];
    let invIdx = 1;
    let cashIdx = 1;

    if (warehouse_id) {
      invConditions.push(`branch_id = $${invIdx++}`);
      invParams.push(warehouse_id);

      cashConditions.push(`branch_id = $${cashIdx++}`);
      cashParams.push(warehouse_id);
    }

    if (from) {
      invConditions.push(`invoice_date >= $${invIdx++}`);
      invParams.push(from);

      cashConditions.push(`COALESCE(transaction_date, created_at::date) >= $${cashIdx++}::date`);
      cashParams.push(from);
    }

    if (to) {
      invConditions.push(`invoice_date <= $${invIdx++}`);
      invParams.push(to);

      cashConditions.push(`COALESCE(transaction_date, created_at::date) <= $${cashIdx++}::date`);
      cashParams.push(to);
    }

    const [invRes, cashRes, custRes] = await Promise.all([
      pool.query(
        `
        SELECT id, customer_name, customer_phone, total, subtotal, discount_total, paid_amount, remaining_amount, previous_balance,
               to_char(invoice_date, 'YYYY-MM-DD') AS invoice_date,
               to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at
        FROM invoices
        WHERE ${invConditions.join(" AND ")}
        ORDER BY invoice_date ASC, created_at ASC
        `,
        invParams,
      ),
      pool.query(
        `
        SELECT id, customer_name, amount,
               to_char(COALESCE(transaction_date, created_at::date), 'YYYY-MM-DD') AS transaction_date,
               to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at
        FROM cash_in
        WHERE ${cashConditions.join(" AND ")}
        ORDER BY COALESCE(transaction_date, created_at::date) ASC, created_at ASC
        `,
        cashParams,
      ),
      pool.query(`SELECT id, name, phone, is_market_customer FROM customers`),
    ]);

    const isBranch1 = Number(warehouse_id) === 1;
    const marketMap = new Map();
    const customerMap = new Map();
    const profilePhoneMap = new Map();

    for (const c of custRes.rows) {
      const k = getCustomerLookupKey(c.name);
      marketMap.set(k, Boolean(c.is_market_customer));
      if (!customerMap.has(k)) {
        customerMap.set(k, c.name);
      }
      if (c.phone && c.phone.trim()) {
        profilePhoneMap.set(k, c.phone.trim());
      }
    }

    const customerGroups = new Map();

    for (const inv of invRes.rows) {
      const rawName = inv.customer_name ? inv.customer_name.trim() : "";
      if (!rawName) continue;
      const key = getCustomerLookupKey(rawName);
      if (!customerGroups.has(key)) {
        customerGroups.set(key, { displayName: customerMap.get(key) || rawName, invoices: [], payments: [] });
      }
      customerGroups.get(key).invoices.push(inv);
    }

    for (const pay of cashRes.rows) {
      const rawName = pay.customer_name ? pay.customer_name.trim() : "";
      if (!rawName) continue;
      const key = getCustomerLookupKey(rawName);
      if (!customerGroups.has(key)) {
        customerGroups.set(key, { displayName: customerMap.get(key) || rawName, invoices: [], payments: [] });
      }
      customerGroups.get(key).payments.push(pay);
    }

    const results = [];

    for (const [key, group] of customerGroups.entries()) {
      const rows = [];
      let totalSales = 0;
      let totalPaid = 0;
      let lastDate = null;

      for (const inv of group.invoices) {
        const subtotal = toNumber(inv.subtotal != null ? inv.subtotal : inv.total);
        const discount = toNumber(inv.discount_total);
        const total = toNumber(inv.total);
        const paid = toNumber(inv.paid_amount);
        const remaining = toNumber(inv.remaining_amount);
        // Match getCustomerDebtDetails (line 1630): always set a numeric previous_balance (0 for Branch 2)
        // so cumulative invoice remaining_amount replaces currentBalance instead of double-counting previous_balance!
        const prevBal = isBranch1 && inv.previous_balance != null ? toNumber(inv.previous_balance) : 0;
        const invDate = (inv.invoice_date || "").substring(0, 10);

        totalSales += subtotal;
        totalPaid += paid;
        if (invDate && (!lastDate || invDate > lastDate)) lastDate = invDate;

        rows.push({
          record_type: "invoice",
          invoice_id: inv.id,
          invoice_date: invDate,
          subtotal,
          discount_total: discount,
          total,
          paid_amount: paid,
          remaining_amount: remaining,
          previous_balance: prevBal,
          created_at: inv.created_at || "",
        });
      }

      for (const pay of group.payments) {
        const payAmount = toNumber(pay.amount);
        totalPaid += payAmount;
        const payDate = (pay.transaction_date || "").substring(0, 10);

        rows.push({
          record_type: "payment",
          invoice_id: pay.id,
          invoice_date: payDate,
          subtotal: 0,
          discount_total: 0,
          total: 0,
          paid_amount: payAmount,
          remaining_amount: 0,
          previous_balance: undefined,
          created_at: pay.created_at || "",
        });
      }

      const indexed = rows.map((row, index) => ({ row, index }));
      indexed.sort((left, right) => {
        const lDate = (left.row.invoice_date || "").substring(0, 10);
        const rDate = (right.row.invoice_date || "").substring(0, 10);
        const byDate = lDate.localeCompare(rDate);
        if (byDate !== 0) return byDate;

        const lTime = left.row.created_at ? String(left.row.created_at) : "";
        const rTime = right.row.created_at ? String(right.row.created_at) : "";
        const byTime = lTime.localeCompare(rTime);
        if (byTime !== 0) return byTime;

        return left.index - right.index;
      });

      let currentBalance = 0;
      let start = 0;

      while (start < indexed.length) {
        const dayKey = (indexed[start].row.invoice_date || "").substring(0, 10);
        let end = start;
        while (
          end < indexed.length &&
          (indexed[end].row.invoice_date || "").substring(0, 10) === dayKey
        ) {
          end++;
        }

        const dayRows = indexed.slice(start, end).map((e) => e.row);
        while (dayRows.length > 0) {
          let nextIndex = dayRows.findIndex(
            (r) => r.record_type === "invoice" && balancesMatch(r.previous_balance, currentBalance),
          );

          if (nextIndex === -1) {
            nextIndex = dayRows.findIndex(
              (r) =>
                r.record_type !== "invoice" &&
                dayRows.some(
                  (c) =>
                    c.record_type === "invoice" &&
                    balancesMatch(c.previous_balance, currentBalance - toNumber(r.paid_amount)),
                ),
            );
          }

          if (nextIndex === -1) nextIndex = 0;
          const [row] = dayRows.splice(nextIndex, 1);

          if (row.record_type === "invoice") {
            currentBalance =
              row.previous_balance != null
                ? toNumber(row.remaining_amount)
                : currentBalance + toNumber(row.remaining_amount);
          } else {
            currentBalance -= toNumber(row.paid_amount);
          }
        }

        start = end;
      }

      const netDebt = Math.round(currentBalance * 100) / 100;

      let customerPhone = null;
      if (group.invoices && group.invoices.length > 0) {
        for (let i = group.invoices.length - 1; i >= 0; i--) {
          const p = (group.invoices[i].customer_phone || "").trim();
          if (p) {
            customerPhone = p;
            break;
          }
        }
      }
      if (!customerPhone && profilePhoneMap.get(key)) {
        customerPhone = profilePhoneMap.get(key);
      }

      results.push({
        customer_name: group.displayName,
        customer_phone: customerPhone || null,
        total_sales: Math.round(totalSales * 100) / 100,
        total_paid: Math.round(totalPaid * 100) / 100,
        balance_due: netDebt,
        last_invoice_date: lastDate,
        is_market_customer: marketMap.get(key) || false,
      });
    }

    if (show_all === "1" || show_all === "true") {
      for (const c of custRes.rows) {
        const k = getCustomerLookupKey(c.name);
        if (!customerGroups.has(k)) {
          results.push({
            customer_name: c.name,
            customer_phone: (c.phone || "").trim() || null,
            total_sales: 0,
            total_paid: 0,
            balance_due: 0,
            last_invoice_date: null,
            is_market_customer: Boolean(c.is_market_customer),
          });
        }
      }
    }

    let filtered = results;
    if (show_all !== "1" && show_all !== "true") {
      filtered = filtered.filter((r) => Math.abs(r.balance_due) > 0.01);
    }
    if (market_only === "1" || market_only === "true") {
      filtered = filtered.filter((r) => r.is_market_customer);
    }
    if (customer_name && customer_name.trim()) {
      const q = getCustomerLookupKey(customer_name);
      filtered = filtered.filter((r) => getCustomerLookupKey(r.customer_name).includes(q));
    }

    filtered.sort((a, b) => {
      const diff = Number(b.balance_due || 0) - Number(a.balance_due || 0);
      if (diff !== 0) return diff;
      return a.customer_name.localeCompare(b.customer_name, "ar");
    });

    customerBalancesCache.set(cacheKey, { timestamp: Date.now(), data: filtered });
    res.setHeader("X-Balances-Cache", "MISS");
    res.json(filtered);
  } catch (err) {
    console.error("CUSTOMER BALANCES ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* ===============================
   📄 كشف حساب عميل تفصيلي
================================ */
exports.getCustomerDebtDetails = async (req, res) => {
  try {
    const { customer_name, from, to, warehouse_id } = req.query;

    if (!customer_name) {
      return res.status(400).json({ error: "customer_name مطلوب" });
    }

    const targetKey = getCustomerLookupKey(customer_name);
    if (!targetKey) {
      return res.json([]);
    }

    let invoiceConditions = [
      "i.customer_name IS NOT NULL",
      "BTRIM(i.customer_name) <> ''",
      `(${sqlCustomerCanonicalExpr("i.customer_name")} = $1)`,
      "i.movement_type = 'sale'",
      "i.is_void = false",
    ];
    let paymentConditions = [
      "cp.source_type = 'customer_payment'",
      "cp.customer_name IS NOT NULL",
      "BTRIM(cp.customer_name) <> ''",
      `(${sqlCustomerCanonicalExpr("cp.customer_name")} = $1)`,
    ];

    let values = [targetKey];
    let idx = 2;

    if (from) {
      const param = `$${idx++}`;
      invoiceConditions.push(`i.invoice_date >= ${param}`);
      paymentConditions.push(`COALESCE(cp.transaction_date::date, cp.created_at::date) >= ${param}::date`);
      values.push(from);
    }

    if (to) {
      const param = `$${idx++}`;
      invoiceConditions.push(`i.invoice_date <= ${param}`);
      paymentConditions.push(`COALESCE(cp.transaction_date::date, cp.created_at::date) <= ${param}::date`);
      values.push(to);
    }

    if (warehouse_id) {
      const param = `$${idx++}`;
      invoiceConditions.push(`i.branch_id = ${param}`);
      paymentConditions.push(`cp.branch_id = ${param}`);
      values.push(warehouse_id);
    }

    const invoiceWhere = `WHERE ${invoiceConditions.join(" AND ")}`;
    const paymentWhere = `WHERE ${paymentConditions.join(" AND ")}`;

    const isBranch1 = Number(warehouse_id) === 1;
    const prevBalanceCol = isBranch1 ? "i.previous_balance" : "0 AS previous_balance";
    const additionalAmountCol = isBranch1 ? "i.additional_amount" : "0 AS additional_amount";

    const result = await pool.query(
      `
      -- 🧾 الفواتير
      SELECT
        'invoice' AS record_type,
        i.id AS invoice_id,
        to_char(i.invoice_date, 'YYYY-MM-DD') AS invoice_date,
        COALESCE(i.subtotal, i.total) AS subtotal,
        COALESCE(i.discount_total, 0) AS discount_total,
        i.total,
        i.paid_amount,
        i.remaining_amount,
        ${prevBalanceCol},
        ${additionalAmountCol},
        to_char(i.created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at,
        NULL::varchar AS whatsapp_status
      FROM invoices i
      ${invoiceWhere}

      UNION ALL

      -- 💰 سندات الدفع
      SELECT
        'payment' AS record_type,
        cp.id AS invoice_id,
        to_char(COALESCE(cp.transaction_date, cp.created_at::date), 'YYYY-MM-DD') AS invoice_date,
        0 AS subtotal,
        0 AS discount_total,
        0 AS total,
        cp.amount AS paid_amount,
        0 AS remaining_amount,
        0 AS previous_balance,
        0 AS additional_amount,
        to_char(cp.created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at,
        cp.whatsapp_status
      FROM cash_in cp
      ${paymentWhere}

      ORDER BY invoice_date ASC, created_at ASC
      `,
      values,
    );

    const toNumber = (v) => {
      const n = Number(v ?? 0);
      return Number.isFinite(n) ? n : 0;
    };
    const BALANCE_EPSILON = 0.01;
    const balancesMatch = (a, b) => Math.abs(toNumber(a) - toNumber(b)) <= BALANCE_EPSILON;

    const toIsoDateString = (d) => {
      if (!d) return "";
      if (d instanceof Date) return isNaN(d.getTime()) ? "" : d.toISOString();
      const parsed = new Date(d);
      return isNaN(parsed.getTime()) ? String(d) : parsed.toISOString();
    };

    // ⚡ ترتيب ذكي للحركات المتزامنة في نفس اليوم (مثل سداد دفعة تسبق فاتورة مسجل بها الحساب السابق)
    const indexed = result.rows.map((row, index) => ({ row, index }));
    indexed.sort((left, right) => {
      const leftDate = (left.row.invoice_date || "").substring(0, 10);
      const rightDate = (right.row.invoice_date || "").substring(0, 10);
      const byDate = leftDate.localeCompare(rightDate);
      if (byDate !== 0) return byDate;

      const leftTime = left.row.created_at || "";
      const rightTime = right.row.created_at || "";
      const byTime = leftTime.localeCompare(rightTime);
      if (byTime !== 0) return byTime;

      return left.index - right.index;
    });

    const orderedRows = [];
    let currentBalance = 0;
    let start = 0;

    while (start < indexed.length) {
      const dayKey = (indexed[start].row.invoice_date || "").substring(0, 10);
      let end = start;
      while (
        end < indexed.length &&
        (indexed[end].row.invoice_date || "").substring(0, 10) === dayKey
      ) {
        end++;
      }

      const dayRows = indexed.slice(start, end).map((e) => e.row);
      while (dayRows.length > 0) {
        let nextIndex = dayRows.findIndex(
          (r) => r.record_type === "invoice" && balancesMatch(r.previous_balance, currentBalance)
        );

        if (nextIndex === -1) {
          nextIndex = dayRows.findIndex(
            (r) =>
              r.record_type !== "invoice" &&
              dayRows.some(
                (c) =>
                  c.record_type === "invoice" &&
                  balancesMatch(c.previous_balance, currentBalance - toNumber(r.paid_amount))
              )
          );
        }

        if (nextIndex === -1) nextIndex = 0;
        const [row] = dayRows.splice(nextIndex, 1);

        const paid = toNumber(row.paid_amount);
        const remaining = toNumber(row.remaining_amount);

        if (row.record_type === "invoice") {
          currentBalance =
            row.previous_balance != null
              ? remaining
              : currentBalance + remaining;
        } else {
          currentBalance -= paid;
        }

        orderedRows.push({
          ...row,
          remaining_amount: currentBalance,
          running_balance: currentBalance,
        });
      }

      start = end;
    }

    res.json(orderedRows);
  } catch (err) {
    console.error("CUSTOMER DEBT DETAILS ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* =========================================================
   كشف حساب الموردين - Supplier Balances
   ========================================================= */

exports.getSupplierBalances = async (req, res) => {
  try {
    await ensureSupplierAdjustmentsTable();
    const { supplier_id, supplier_name, warehouse_id, to } = req.query;
    const safeTo = to && /^\d{4}-\d{2}-\d{2}$/.test(String(to).trim()) ? String(to).trim() : null;

    let conditions = [];
    let invConditions = ["movement_type = 'purchase'", "is_void IS NOT TRUE"];
    let payConditions = [
      "entry_type = 'supplier_payment'",
      "supplier_id IS NOT NULL",
      "invoice_id IS NULL",
    ];
    let adjConditions = ["supplier_id IS NOT NULL"];
    let cteConditions = [
      "movement_type = 'purchase'",
      "is_void IS NOT TRUE",
      "supplier_id IS NOT NULL",
    ];
    let values = [];
    let idx = 1;

    let toParam = null;
    if (safeTo) {
      toParam = `$${idx++}`;
      invConditions.push(`invoice_date <= ${toParam}::date`);
      payConditions.push(`COALESCE(transaction_date, created_at::date) <= ${toParam}::date`);
      adjConditions.push(`adjustment_date <= ${toParam}::date`);
      cteConditions.push(`invoice_date <= ${toParam}::date`);
      values.push(safeTo);
    }

    if (supplier_id) {
      const pId = `$${idx++}`;
      conditions.push(`s.id = ${pId}`);
      values.push(Number(supplier_id));
    } else if (supplier_name) {
      const cleanName = String(supplier_name).trim().replace(/[-\u2013\u2014]/g, " ").replace(/\s+/g, " ");
      if (cleanName) {
        const escapedNorm = normalizeSupplierSearchArabic(cleanName).replace(
          /[\\%_]/g,
          "\\$&",
        );
        const escapedRaw = cleanName.replace(/[\\%_]/g, "\\$&");
        const pNorm = `$${idx++}`;
        const pRaw = `$${idx++}`;
        conditions.push(
          `(translate(regexp_replace(regexp_replace(BTRIM(s.name), '[-\\u2013\\u2014]', ' ', 'g'), '\\s+', ' ', 'g'), 'أإآٱىة', 'اااايه') ILIKE ${pNorm} ESCAPE '\\' OR s.name ILIKE ${pRaw} ESCAPE '\\')`,
        );
        values.push(`%${escapedNorm}%`, `%${escapedRaw}%`);
      }
    }

    if (warehouse_id) {
      const supportsVerification =
        Number(warehouse_id) === 1 || Number(warehouse_id) === 2;
      if (supportsVerification) {
        await ensureSupplierVerificationsTable();
      }
      const p = `$${idx++}`;
      invConditions.push(`branch_id = ${p}`);
      payConditions.push(`branch_id = ${p}`);
      adjConditions.push(`branch_id = ${p}`);
      cteConditions.push(`branch_id = ${p}`);
      const invToCond = toParam ? ` AND invoice_date <= ${toParam}::date` : "";
      const payToCond = toParam ? ` AND COALESCE(transaction_date, created_at::date) <= ${toParam}::date` : "";
      const adjToCond = toParam ? ` AND adjustment_date <= ${toParam}::date` : "";
      const verifiedBranchCond =
        supportsVerification && !toParam
          ? `\n          OR EXISTS (SELECT 1 FROM supplier_branch_verifications WHERE supplier_id = s.id AND branch_id = ${p} AND is_verified = true)`
          : "";
      // Show suppliers that have activity in this branch (plus branch-verified suppliers in Branch 1 or Branch 2)
      conditions.push(
        `(EXISTS (SELECT 1 FROM invoices WHERE supplier_id = s.id AND movement_type = 'purchase' AND is_void IS NOT TRUE AND branch_id = ${p}${invToCond})
          OR EXISTS (SELECT 1 FROM cash_out WHERE supplier_id = s.id AND entry_type = 'supplier_payment' AND invoice_id IS NULL AND branch_id = ${p}${payToCond})
          OR EXISTS (SELECT 1 FROM supplier_adjustments WHERE supplier_id = s.id AND branch_id = ${p}${adjToCond})${verifiedBranchCond})`,
      );
      values.push(warehouse_id);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const invWhere = invConditions.join(" AND ");
    const payWhere = payConditions.join(" AND ");
    const adjWhere = adjConditions.join(" AND ");
    const cteWhere = cteConditions.join(" AND ");

    const result = await pool.query(
      `
      WITH opening AS (
        SELECT DISTINCT ON (supplier_id)
          supplier_id,
          CASE
            WHEN EXISTS (
              SELECT 1
              FROM supplier_adjustments sa
              WHERE sa.supplier_id = invoices.supplier_id
                AND sa.branch_id = invoices.branch_id
                AND sa.created_at < (invoices.created_at AT TIME ZONE 'UTC')
            ) THEN 0
            ELSE COALESCE(previous_balance, 0)
          END AS opening_balance
        FROM invoices
        WHERE ${cteWhere}
        ORDER BY supplier_id, invoice_date ASC, id ASC
      )
      SELECT
        s.id AS supplier_id,
        s.name AS supplier_name,
        COALESCE(inv.total_purchases, 0) AS total_purchases,
        COALESCE(inv.total_paid_invoices, 0) AS total_paid_invoices,
        COALESCE(pay.total_payments, 0) AS total_payments,
        COALESCE(adj.total_adjustments, 0) AS total_adjustments,
        COALESCE(o.opening_balance, 0) AS opening_balance,
        COALESCE(o.opening_balance, 0)
          + COALESCE(inv.total_purchases, 0)
          - COALESCE(inv.total_paid_invoices, 0)
          - COALESCE(pay.total_payments, 0)
          + COALESCE(adj.total_adjustments, 0)
        AS balance_due,
        inv.last_invoice_date
      FROM suppliers s
      LEFT JOIN (
        SELECT
          supplier_id,
          SUM(total) AS total_purchases,
          SUM(paid_amount) AS total_paid_invoices,
          MAX(invoice_date) AS last_invoice_date
        FROM invoices
        WHERE ${invWhere}
        GROUP BY supplier_id
      ) inv ON inv.supplier_id = s.id
      LEFT JOIN (
        SELECT
          supplier_id,
          SUM(amount) AS total_payments
        FROM cash_out
        WHERE ${payWhere}
        GROUP BY supplier_id
      ) pay ON pay.supplier_id = s.id
      LEFT JOIN (
        SELECT
          supplier_id,
          SUM(amount) AS total_adjustments
        FROM supplier_adjustments
        WHERE ${adjWhere}
        GROUP BY supplier_id
      ) adj ON adj.supplier_id = s.id
      LEFT JOIN opening o ON o.supplier_id = s.id
      ${whereClause}
      ORDER BY balance_due DESC, s.name ASC
      `,
      values,
    );

    res.json(result.rows);
  } catch (err) {
    console.error("SUPPLIER BALANCES ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

// ============================================================
//  حساب مديونية المخزن (عام واحد: المعرض ↔ المخزن)
//  balance_due = رصيد افتتاحي + Σ(قيمة التحويلات) − Σ(مدفوعات "سداد للمخزن")
//  الرصيد الافتتاحي وتاريخ البداية مخزّنين في app_settings.
// ============================================================
const WAREHOUSE_DEBT_OPENING_BALANCE_KEY = "warehouse_debt_opening_balance";
const WAREHOUSE_DEBT_OPENING_DATE_KEY = "warehouse_debt_opening_date";

async function readWarehouseAccountSettings() {
  const { rows } = await pool.query(
    `SELECT key, value FROM app_settings WHERE key = ANY($1)`,
    [[WAREHOUSE_DEBT_OPENING_BALANCE_KEY, WAREHOUSE_DEBT_OPENING_DATE_KEY]],
  );
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  const opening_balance =
    Number(map[WAREHOUSE_DEBT_OPENING_BALANCE_KEY] || 0) || 0;
  const opening_date = map[WAREHOUSE_DEBT_OPENING_DATE_KEY] || null; // YYYY-MM-DD أو null
  return { opening_balance, opening_date };
}

exports.getWarehouseAccount = async (req, res) => {
  try {
    const { opening_balance, opening_date } = await readWarehouseAccountSettings();

    // لو فيه تاريخ بداية: نحسب التحويلات/المدفوعات من التاريخ ده فصاعدًا فقط
    const transferDateCond = opening_date
      ? `AND (st.created_at AT TIME ZONE 'Africa/Cairo')::date >= $1::date`
      : ``;
    const payDateCond = opening_date ? `AND co.transaction_date >= $1::date` : ``;
    const params = opening_date ? [opening_date] : [];

    // التحويلات (مدين) — قيمة البضاعة المسحوبة، باستثناء الملغيّة
    const transfersRes = await pool.query(
      `
      SELECT
        st.id                                             AS transfer_id,
        to_char(st.created_at AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD') AS date,
        st.note                                           AS note,
        COALESCE(SUM(sti.total_price), 0)                 AS amount
      FROM stock_transfer_items sti
      JOIN stock_transfers st ON st.id = sti.transfer_id
      WHERE st.status IS DISTINCT FROM 'cancelled'
        AND sti.status IS DISTINCT FROM 'cancelled'
        ${transferDateCond}
      GROUP BY st.id, st.created_at, st.note
      ORDER BY st.created_at ASC, st.id ASC
      `,
      params,
    );

    // المدفوعات (دائن) — قيود "سداد للمخزن" من أي فرع
    const paymentsRes = await pool.query(
      `
      SELECT
        co.id,
        to_char(co.transaction_date, 'YYYY-MM-DD') AS date,
        co.permission_number,
        co.name,
        co.notes,
        co.branch_id,
        co.amount
      FROM cash_out co
      WHERE co.entry_type = 'warehouse_settlement'
        ${payDateCond}
      ORDER BY co.transaction_date ASC, co.id ASC
      `,
      params,
    );

    // سداد للمعرض (مدين) — قيود "سداد للمعرض" (وارد نقدي من المخزن)
    const refundsDateCond = opening_date ? `AND ci.transaction_date >= $1::date` : ``;
    const refundsRes = await pool.query(
      `
      SELECT
        ci.id,
        to_char(ci.transaction_date, 'YYYY-MM-DD') AS date,
        ci.customer_name AS name,
        ci.description AS notes,
        ci.branch_id,
        ci.amount
      FROM cash_in ci
      WHERE ci.source_type = 'warehouse_settlement'
        AND ci.branch_id = 1
        ${refundsDateCond}
      ORDER BY ci.transaction_date ASC, ci.id ASC
      `,
      params,
    );

    const transfers_total = transfersRes.rows.reduce(
      (s, r) => s + Number(r.amount || 0),
      0,
    );
    const payments_total = paymentsRes.rows.reduce(
      (s, r) => s + Number(r.amount || 0),
      0,
    );
    const warehouse_refunds_total = refundsRes.rows.reduce(
      (s, r) => s + Number(r.amount || 0),
      0,
    );
    const balance_due = opening_balance + transfers_total - payments_total + warehouse_refunds_total;

    // كشف حساب موحّد مرتّب بالتاريخ (التحويلات مدين، مدفوعات سداد للمخزن دائن، وسداد للمعرض مدين)
    const ledger = [
      ...transfersRes.rows.map((r) => ({
        kind: "debit",
        date: r.date,
        ref: `تحويل #${r.transfer_id}`,
        transfer_id: r.transfer_id,
        note: r.note || null,
        amount: Number(r.amount || 0),
      })),
      ...paymentsRes.rows.map((r) => ({
        kind: "credit",
        date: r.date,
        ref: r.permission_number ? `إذن ${r.permission_number}` : `سداد #${r.id}`,
        cash_out_id: r.id,
        name: r.name || null,
        note: r.notes || null,
        branch_id: r.branch_id,
        amount: Number(r.amount || 0),
      })),
      ...refundsRes.rows.map((r) => ({
        kind: "debit",
        date: r.date,
        ref: `سداد للمعرض #${r.id}`,
        cash_in_id: r.id,
        name: r.name || "المخزن",
        note: r.notes || null,
        branch_id: r.branch_id,
        amount: Number(r.amount || 0),
      })),
    ].sort((a, b) => {
      const da = new Date(a.date).getTime();
      const db = new Date(b.date).getTime();
      if (da !== db) return da - db;
      if (a.kind === b.kind) return 0;
      return a.kind === "debit" ? -1 : 1; // التحويل قبل السداد في نفس اليوم
    });

    res.json({
      opening_balance,
      opening_date,
      transfers_total,
      payments_total,
      warehouse_refunds_total,
      balance_due,
      ledger,
    });
  } catch (err) {
    console.error("WAREHOUSE ACCOUNT ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

exports.setWarehouseAccountOpening = async (req, res) => {
  try {
    const { opening_balance, opening_date } = req.body || {};

    const balanceNum = Number(opening_balance);
    if (!Number.isFinite(balanceNum)) {
      return res.status(400).json({ error: "الرصيد الافتتاحي غير صحيح" });
    }
    if (opening_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(opening_date))) {
      return res.status(400).json({ error: "تاريخ البداية غير صحيح" });
    }

    await pool.query(
      `
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      `,
      [WAREHOUSE_DEBT_OPENING_BALANCE_KEY, String(balanceNum)],
    );
    await pool.query(
      `
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      `,
      [WAREHOUSE_DEBT_OPENING_DATE_KEY, opening_date ? String(opening_date) : null],
    );

    res.json({
      success: true,
      opening_balance: balanceNum,
      opening_date: opening_date || null,
    });
  } catch (err) {
    console.error("SET WAREHOUSE OPENING ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

exports.getSupplierDebtDetails = async (req, res) => {
  try {
    await ensureSupplierAdjustmentsTable();
    const { supplier_id, from, to, warehouse_id } = req.query;

    if (!supplier_id) {
      return res.status(400).json({ error: "supplier_id مطلوب" });
    }

    let invoiceConditions = [
      "i.supplier_id = $1",
      "i.movement_type = 'purchase'",
      "i.is_void IS NOT TRUE",
    ];
    let paymentConditions = [
      "co.supplier_id = $1",
      "co.entry_type = 'supplier_payment'",
      "co.invoice_id IS NULL",
    ];
    let adjustmentConditions = ["sa.supplier_id = $1"];
    let values = [supplier_id];
    let idx = 2;

    if (warehouse_id) {
      const p = `$${idx++}`;
      invoiceConditions.push(`i.branch_id = ${p}`);
      paymentConditions.push(`co.branch_id = ${p}`);
      adjustmentConditions.push(`sa.branch_id = ${p}`);
      values.push(warehouse_id);
    }

    if (from) {
      const p = `$${idx++}`;
      invoiceConditions.push(`i.invoice_date >= ${p}`);
      paymentConditions.push(`co.transaction_date >= ${p}`);
      adjustmentConditions.push(`sa.adjustment_date >= ${p}`);
      values.push(from);
    }
    if (to) {
      const p = `$${idx++}`;
      invoiceConditions.push(`i.invoice_date <= ${p}`);
      paymentConditions.push(`co.transaction_date <= ${p}`);
      adjustmentConditions.push(`sa.adjustment_date <= ${p}`);
      values.push(to);
    }

    const invoiceWhere = `WHERE ${invoiceConditions.join(" AND ")}`;
    const paymentWhere = `WHERE ${paymentConditions.join(" AND ")}`;
    const adjustmentWhere = `WHERE ${adjustmentConditions.join(" AND ")}`;

    const result = await pool.query(
      `
      SELECT
        ledger.record_type,
        ledger.record_id,
        ledger.record_date,
        ledger.total,
        ledger.paid_amount,
        ledger.remaining_amount,
        ledger.previous_balance,
        ledger.notes,
        ledger.permission_number,
        ledger.adjustment_amount,
        ledger.attachment_count,
        ledger.whatsapp_status
      FROM (
        -- فواتير مشتريات
        SELECT
          'invoice' AS record_type,
          i.id AS record_id,
          i.invoice_date AS record_date,
          (i.created_at AT TIME ZONE 'UTC') AS sort_ts,
          i.total,
          i.paid_amount,
          i.remaining_amount,
          COALESCE(i.previous_balance, 0) AS previous_balance,
          NULL AS notes,
          NULL AS permission_number,
          0::numeric AS adjustment_amount,
          COALESCE(ia.att_count, 0)::int AS attachment_count,
          NULL::varchar AS whatsapp_status
        FROM invoices i
        LEFT JOIN (
          SELECT invoice_id, COUNT(*)::int AS att_count
          FROM invoice_attachments
          GROUP BY invoice_id
        ) ia ON ia.invoice_id = i.id
        ${invoiceWhere}

        UNION ALL

        -- دفعات المورد
        SELECT
          'payment' AS record_type,
          co.id AS record_id,
          co.transaction_date AS record_date,
          (co.created_at AT TIME ZONE 'UTC') AS sort_ts,
          0 AS total,
          co.amount AS paid_amount,
          0 AS remaining_amount,
          0 AS previous_balance,
          co.notes,
          co.permission_number,
          0::numeric AS adjustment_amount,
          0::int AS attachment_count,
          co.whatsapp_status
        FROM cash_out co
        ${paymentWhere}

        UNION ALL

        -- تسويات وأرصدة المورد (لكل فرع)
        SELECT
          'adjustment' AS record_type,
          sa.id AS record_id,
          sa.adjustment_date AS record_date,
          sa.created_at AS sort_ts,
          CASE WHEN sa.amount > 0 THEN sa.amount ELSE 0 END AS total,
          CASE WHEN sa.amount < 0 THEN ABS(sa.amount) ELSE 0 END AS paid_amount,
          0 AS remaining_amount,
          0 AS previous_balance,
          sa.notes,
          'تسوية #' || sa.id::text AS permission_number,
          sa.amount AS adjustment_amount,
          0::int AS attachment_count,
          NULL::varchar AS whatsapp_status
        FROM supplier_adjustments sa
        ${adjustmentWhere}
      ) ledger
      ORDER BY
        ledger.record_date ASC,
        ledger.sort_ts ASC,
        CASE ledger.record_type WHEN 'invoice' THEN 1 WHEN 'payment' THEN 2 ELSE 3 END ASC,
        ledger.record_id ASC
      `,
      values,
    );

    res.json(result.rows);
  } catch (err) {
    console.error("SUPPLIER DEBT DETAILS ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

exports.settleSupplierBalance = async (req, res) => {
  const user = req.user;
  if (!user || user.role !== "admin") {
    return res.status(403).json({
      error: "غير مصرح - يتطلب صلاحيات الإدارة (Admin)",
    });
  }

  const branchId = Number(req.body?.branch_id ?? user.branch_id);
  // Strictly isolated to Main Warehouse branch (branch_id = 2) ONLY
  if (branchId !== 2) {
    return res.status(403).json({
      error:
        "تسوية أرصدة الموردين مفعلة لفرع المخزن الرئيسي فقط (branch_id = 2) ولا تؤثر على المعرض",
    });
  }

  const supplierId = Number(req.body?.supplier_id);
  const targetBalance = Number(req.body?.target_balance);
  const rawDate = req.body?.adjustment_date ? String(req.body.adjustment_date).trim() : "";
  const adjustmentDate =
    rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const customNotes = req.body?.notes ? String(req.body.notes).trim() : "";

  if (!Number.isInteger(supplierId) || supplierId <= 0) {
    return res.status(400).json({ error: "معرف المورد غير صحيح" });
  }
  if (!Number.isFinite(targetBalance)) {
    return res.status(400).json({ error: "الرصيد الفعلي المستهدف غير صحيح" });
  }

  let client;
  try {
    await ensureSupplierAdjustmentsTable();
    client = await pool.connect();
    await client.query("BEGIN");

    const supRes = await client.query(
      `SELECT id, name FROM suppliers WHERE id = $1`,
      [supplierId],
    );
    if (!supRes.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "المورد غير موجود" });
    }

    const current = await computeSupplierBranchBalance(client, supplierId, 2);
    const roundedTarget = Math.round(targetBalance * 100) / 100;
    const delta = Math.round((roundedTarget - current.balance_due) * 100) / 100;

    if (delta === 0) {
      await client.query("COMMIT");
      return res.json({
        success: true,
        unchanged: true,
        branch_id: 2,
        supplier_id: supplierId,
        supplier_name: supRes.rows[0].name,
        previous_balance: current.balance_due,
        target_balance: roundedTarget,
        delta: 0,
        new_balance: roundedTarget,
      });
    }

    const defaultNote = `تسوية رصيد المورد الفعلي (فرع المخزن الرئيسي) إلى ${roundedTarget.toLocaleString("en-US")} ج.م`;
    const insRes = await client.query(
      `
      INSERT INTO supplier_adjustments
        (branch_id, supplier_id, amount, adjustment_date, settlement_type, previous_balance_snapshot, target_balance, notes, created_by, created_by_name)
      VALUES
        ($1, $2, $3, $4::date, 'balance_settlement', $5, $6, $7, $8, $9)
      RETURNING *
      `,
      [
        2,
        supplierId,
        delta,
        adjustmentDate,
        current.balance_due,
        roundedTarget,
        customNotes || defaultNote,
        Number(user.id) || null,
        user.full_name || user.username || null,
      ],
    );

    const updated = await computeSupplierBranchBalance(client, supplierId, 2);
    await client.query("COMMIT");

    res.json({
      success: true,
      branch_id: 2,
      supplier_id: supplierId,
      supplier_name: supRes.rows[0].name,
      adjustment: insRes.rows[0],
      previous_balance: current.balance_due,
      delta,
      new_balance: updated.balance_due,
    });
  } catch (err) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {}
    }
    console.error("SETTLE SUPPLIER BALANCE ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  } finally {
    if (client) client.release();
  }
};

exports.deleteSupplierAdjustment = async (req, res) => {
  const user = req.user;
  if (!user || user.role !== "admin") {
    return res.status(403).json({
      error: "غير مصرح - يتطلب صلاحيات الإدارة (Admin)",
    });
  }

  const adjustmentId = Number(req.params.id);
  if (!Number.isInteger(adjustmentId) || adjustmentId <= 0) {
    return res.status(400).json({ error: "معرف التسوية غير صحيح" });
  }

  try {
    await ensureSupplierAdjustmentsTable();
    // Strictly only allow deleting Branch 2 adjustments
    const delRes = await pool.query(
      `DELETE FROM supplier_adjustments WHERE id = $1 AND branch_id = 2 RETURNING *`,
      [adjustmentId],
    );
    if (!delRes.rows.length) {
      return res.status(404).json({ error: "التسوية غير موجودة في فرع المخزن الرئيسي" });
    }
    res.json({ success: true, deleted: delRes.rows[0] });
  } catch (err) {
    console.error("DELETE SUPPLIER ADJUSTMENT ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* ===============================
   📈 ربحية المبيعات حسب الفواتير
   - فواتير بيع فقط
  - قيمة البيع المعتمدة = الإجمالي النهائي للفواتير بعد استبعاد الحساب السابق
  - صافي الربح = قيمة البيع المعتمدة - إجمالي تكلفة الشراء
   - بنود المرتجع تخصم من تكلفة التقرير لاسترداد تكلفة البضاعة للمخزن
================================ */
exports.getInvoiceSalesProfit = async (req, res) => {
  try {
    await ensureInvoiceItemsCostPriceColumn();

    const {
      branch_id,
      invoice_type,
      customer_name,
      date_from,
      date_to,
      invoice_id,
      clearance_mode,
    } = req.query;

    const clearanceMode = normalizeClearanceMode(clearance_mode);
    const clearanceFilterSql = getClearanceConditionSql("iis", clearanceMode);
    const havingClause =
      clearanceMode === "exclude"
        ? `HAVING COUNT(*) FILTER (WHERE COALESCE(iis.is_clearance, false) IS NOT TRUE) > 0`
        : clearanceMode === "only"
          ? `HAVING COUNT(*) FILTER (WHERE COALESCE(iis.is_clearance, false) = true) > 0`
          : "";

    const conditions = ["i.movement_type = 'sale'", "i.is_void IS NOT TRUE"];
    const values = [];
    let idx = 1;

    if (invoice_id) {
      conditions.push(`i.id = $${idx++}`);
      values.push(Number(invoice_id));
    }

    if (branch_id) {
      conditions.push(`i.branch_id = $${idx++}`);
      values.push(Number(branch_id));
    }

    if (invoice_type) {
      conditions.push(`i.invoice_type = $${idx++}`);
      values.push(invoice_type);
    }

    if (customer_name) {
      conditions.push(`i.customer_name ILIKE $${idx++}`);
      values.push(`%${customer_name}%`);
    }

    if (date_from) {
      conditions.push(
        `COALESCE(i.invoice_date::date, i.created_at::date) >= $${idx++}::date`,
      );
      values.push(date_from);
    }

    if (date_to) {
      conditions.push(
        `COALESCE(i.invoice_date::date, i.created_at::date) <= $${idx++}::date`,
      );
      values.push(date_to);
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const result = await pool.query(
      `
      WITH invoice_scope AS (
        SELECT
          i.id AS invoice_id,
          i.branch_id,
          i.invoice_type,
          COALESCE(i.invoice_date::date, i.created_at::date) AS invoice_date,
          COALESCE(NULLIF(TRIM(i.customer_name), ''), 'عميل نقدي') AS customer_name,
          COALESCE(i.total, 0) AS invoice_total,
          COALESCE(i.apply_items_discount, true) AS apply_items_discount
        FROM invoices i
        ${whereClause}
      ),
      invoice_items_scoped AS (
        SELECT
          inv.invoice_id,
          inv.branch_id,
          inv.invoice_type,
          inv.invoice_date,
          inv.customer_name,
          inv.invoice_total,
          COALESCE(ii.is_clearance, false) AS is_clearance,
          CASE
            WHEN COALESCE(inv.apply_items_discount, true) = false THEN
              CASE WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
              ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0)) END
            ELSE
              CASE WHEN COALESCE(ii.is_return, false)
                THEN -COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0)))
              ELSE COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))) END
          END AS signed_item_total,
          SUM(
            CASE
              WHEN COALESCE(inv.apply_items_discount, true) = false THEN
                CASE WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
                ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0)) END
              ELSE
                CASE WHEN COALESCE(ii.is_return, false)
                  THEN -COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0)))
                ELSE COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))) END
            END
          ) OVER (PARTITION BY inv.invoice_id) AS invoice_items_total,
          CASE
            WHEN COALESCE(ii.is_return, false)
              THEN -(
                COALESCE(ii.quantity, 0)
                * COALESCE(
                    ii.cost_price,
                    CASE
                      WHEN inv.invoice_type = 'retail'
                        THEN COALESCE(p.retail_purchase_price, p.purchase_price, 0)
                      ELSE COALESCE(p.purchase_price, 0)
                    END
                  )
              )
            ELSE COALESCE(ii.quantity, 0)
              * COALESCE(
                  ii.cost_price,
                  CASE
                    WHEN inv.invoice_type = 'retail'
                      THEN COALESCE(p.retail_purchase_price, p.purchase_price, 0)
                    ELSE COALESCE(p.purchase_price, 0)
                  END
                )
          END AS signed_cost
        FROM invoice_scope inv
        JOIN invoice_items ii ON ii.invoice_id = inv.invoice_id
        JOIN products p ON p.id = ii.product_id
      ),
      invoice_items_distributed AS (
        SELECT
          iis.*,
          CASE
            WHEN iis.invoice_items_total = 0 THEN iis.signed_item_total
            ELSE iis.signed_item_total - ((iis.invoice_items_total - iis.invoice_total) * (iis.signed_item_total / iis.invoice_items_total))
          END AS distributed_sales
        FROM invoice_items_scoped iis
      )
      SELECT
        iis.invoice_id,
        iis.branch_id,
        iis.invoice_type,
        iis.invoice_date,
        iis.customer_name,
        COALESCE(SUM(iis.distributed_sales) FILTER (WHERE ${clearanceFilterSql}), 0) AS items_total_after_discount,
        COALESCE(SUM(iis.signed_cost) FILTER (WHERE ${clearanceFilterSql}), 0) AS total_cost,
        COALESCE(SUM(iis.distributed_sales) FILTER (WHERE iis.is_clearance = true), 0) AS clearance_sales_total,
        COUNT(*) FILTER (WHERE iis.is_clearance = true)::int AS clearance_items_count
      FROM invoice_items_distributed iis
      GROUP BY iis.invoice_id, iis.branch_id, iis.invoice_type, iis.invoice_date, iis.customer_name
      ${havingClause}
      ORDER BY iis.invoice_id DESC
      `,
      values,
    );

    const rows = result.rows.map((row) => {
      const itemsTotal = Math.round(Number(row.items_total_after_discount || 0) * 100) / 100;
      const totalCost = Math.round(Number(row.total_cost || 0) * 100) / 100;
      const netProfit = Math.round((itemsTotal - totalCost) * 100) / 100;

      return {
        invoice_id: Number(row.invoice_id),
        branch_id: Number(row.branch_id),
        invoice_type: row.invoice_type,
        invoice_date: row.invoice_date,
        customer_name: row.customer_name,
        items_total_after_discount: itemsTotal,
        total_cost: totalCost,
        net_profit: netProfit,
        clearance_sales_total: Math.round(Number(row.clearance_sales_total || 0) * 100) / 100,
        clearance_items_count: Number(row.clearance_items_count || 0),
      };
    });

    res.json(rows);
  } catch (err) {
    console.error("INVOICE SALES PROFIT ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* ===============================
   📈 الدالة المساعدة لحساب بيانات الرسم البياني الزمني للمصنع
================================ */
async function getTimelineAnalytics({
  normalizedManufacturer,
  chart_invoice_type,
  invoice_type,
  chart_date_from,
  chart_date_to,
  date_from,
  date_to,
  timeline_interval,
  isApplyDistribution,
  includeDebts,
  clearanceMode = "exclude",
}) {
  const effectiveChartDateFrom =
    chart_date_from !== undefined && chart_date_from !== null && chart_date_from !== ""
      ? chart_date_from
      : date_from;
  const effectiveChartDateTo =
    chart_date_to !== undefined && chart_date_to !== null && chart_date_to !== ""
      ? chart_date_to
      : date_to;

  let timeGroupFormat = "'YYYY-MM'";
  if (timeline_interval === 'daily') {
    timeGroupFormat = "'YYYY-MM-DD'";
  } else if (timeline_interval === 'monthly') {
    timeGroupFormat = "'YYYY-MM'";
  } else if (timeline_interval === 'yearly') {
    timeGroupFormat = "'YYYY'";
  } else {
    if (effectiveChartDateFrom && effectiveChartDateTo) {
      const d1 = new Date(effectiveChartDateFrom);
      const d2 = new Date(effectiveChartDateTo);
      const diffDays = Math.ceil(Math.abs(d2 - d1) / (1000 * 60 * 60 * 24));
      if (diffDays <= 45) {
        timeGroupFormat = "'YYYY-MM-DD'";
      }
    } else if (effectiveChartDateFrom && !effectiveChartDateTo) {
      const d1 = new Date(effectiveChartDateFrom);
      const diffDays = Math.ceil(Math.abs(new Date() - d1) / (1000 * 60 * 60 * 24));
      if (diffDays <= 45) {
        timeGroupFormat = "'YYYY-MM-DD'";
      }
    }
  }

  const timelineConditions = [
    `i.movement_type = 'sale'`,
    `i.is_void IS NOT TRUE`,
  ];
  const timelineValues = [];
  let tIdx = 1;

  let timelineManufacturerCondition =
    "WHERE (p.is_active IS NOT FALSE OR EXISTS (SELECT 1 FROM stock s WHERE s.product_id = p.id AND s.quantity != 0))";
  if (normalizedManufacturer && normalizedManufacturer !== "all") {
    timelineManufacturerCondition += ` AND LOWER(TRIM(p.manufacturer)) = LOWER(TRIM($${tIdx++}))`;
    timelineValues.push(normalizedManufacturer);
  }

  // Chart specific invoice type logic
  const activeChartInvoiceType = chart_invoice_type || invoice_type;
  if (activeChartInvoiceType === 'retail') {
    timelineConditions.push(`i.branch_id = $${tIdx++}`);
    timelineValues.push(1);
    timelineConditions.push(`i.invoice_type = $${tIdx++}`);
    timelineValues.push('retail');
  } else if (activeChartInvoiceType === 'wholesale') {
    timelineConditions.push(`i.branch_id = $${tIdx++}`);
    timelineValues.push(2);
    timelineConditions.push(`i.invoice_type = $${tIdx++}`);
    timelineValues.push('wholesale');
  }

  if (effectiveChartDateFrom) {
    timelineConditions.push(`COALESCE(i.invoice_date::date, i.created_at::date) >= $${tIdx++}::date`);
    timelineValues.push(effectiveChartDateFrom);
  }
  if (effectiveChartDateTo) {
    timelineConditions.push(`COALESCE(i.invoice_date::date, i.created_at::date) <= $${tIdx++}::date`);
    timelineValues.push(effectiveChartDateTo);
  }

  const timelineQuery = `
    WITH selected_products AS (
      SELECT p.id AS product_id
      FROM products p
      ${timelineManufacturerCondition}
    ),
    invoice_scope AS (
      SELECT 
        i.id AS invoice_id, 
        i.branch_id, 
        i.invoice_type, 
        COALESCE(i.invoice_date::date, i.created_at::date) AS invoice_date, 
        COALESCE(i.total, 0) AS invoice_total,
        COALESCE(i.apply_items_discount, true) AS apply_items_discount
      FROM invoices i
      WHERE ${timelineConditions.join(" AND ")}
    ),
    selected_invoice_ids AS (
      SELECT DISTINCT ii.invoice_id
      FROM invoice_items ii
      JOIN selected_products sp ON sp.product_id = ii.product_id
      JOIN invoice_scope inv ON inv.invoice_id = ii.invoice_id
    ),
    invoice_items_scoped AS (
      SELECT
        ii.invoice_id,
        ii.product_id,
        COALESCE(ii.is_clearance, false) AS is_clearance,
        ii.quantity, ii.price, ii.discount, ii.total, ii.is_return, ii.cost_price,
        inv.branch_id, inv.invoice_type, inv.invoice_date, inv.invoice_total, inv.apply_items_discount,
        p.purchase_price, p.retail_purchase_price,
        CASE
          WHEN COALESCE(inv.apply_items_discount, true) = false THEN
            CASE WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
            ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0)) END
          ELSE
            CASE WHEN COALESCE(ii.is_return, false)
              THEN -COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0)))
            ELSE COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))) END
        END AS signed_item_total,
        SUM(
          CASE
            WHEN COALESCE(inv.apply_items_discount, true) = false THEN
              CASE WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
              ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0)) END
            ELSE
              CASE WHEN COALESCE(ii.is_return, false)
                THEN -COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0)))
              ELSE COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))) END
          END
        ) OVER (PARTITION BY ii.invoice_id) AS invoice_items_total
      FROM invoice_scope inv
      JOIN selected_invoice_ids sii ON sii.invoice_id = inv.invoice_id
      JOIN invoice_items ii ON ii.invoice_id = inv.invoice_id
      JOIN products p ON p.id = ii.product_id
    )
    SELECT
      TO_CHAR(iis.invoice_date, ${timeGroupFormat}) AS period,
      SUM(
        CASE 
          WHEN ${isApplyDistribution ? 'true' : 'false'} THEN
            CASE
              WHEN iis.invoice_items_total = 0 THEN iis.signed_item_total
              ELSE iis.signed_item_total - ((iis.invoice_items_total - iis.invoice_total) * (iis.signed_item_total / iis.invoice_items_total))
            END
          ELSE
            iis.signed_item_total
        END
      ) AS sales_revenue,
      SUM(
        CASE WHEN COALESCE(iis.is_return, false)
          THEN -(COALESCE(iis.quantity, 0) * COALESCE(iis.cost_price, CASE WHEN iis.invoice_type = 'retail' THEN COALESCE(iis.retail_purchase_price, iis.purchase_price, 0) ELSE COALESCE(iis.purchase_price, 0) END))
        ELSE COALESCE(iis.quantity, 0) * COALESCE(iis.cost_price, CASE WHEN iis.invoice_type = 'retail' THEN COALESCE(iis.retail_purchase_price, iis.purchase_price, 0) ELSE COALESCE(iis.purchase_price, 0) END) END
      ) AS cost_of_goods
    FROM invoice_items_scoped iis
    JOIN selected_products sp ON sp.product_id = iis.product_id
    WHERE ${getClearanceConditionSql("iis", clearanceMode)}
    GROUP BY period
    ORDER BY period ASC
  `;

  const timelineRes = await pool.query(timelineQuery, timelineValues);

  const isIncludeDebts = Boolean(includeDebts);

  const expensesConditions = ["entry_type = 'expense'"];
  const expensesValues = [];
  let eIdx = 1;
  if (activeChartInvoiceType === 'retail') {
    expensesConditions.push(`branch_id = $${eIdx++}`);
    expensesValues.push(1);
  } else if (activeChartInvoiceType === 'wholesale') {
    expensesConditions.push(`branch_id = $${eIdx++}`);
    expensesValues.push(2);
  }
  if (effectiveChartDateFrom) {
    expensesConditions.push(`transaction_date >= $${eIdx++}::date`);
    expensesValues.push(effectiveChartDateFrom);
  }
  if (effectiveChartDateTo) {
    expensesConditions.push(`transaction_date <= $${eIdx++}::date`);
    expensesValues.push(effectiveChartDateTo);
  }

  const expensesQuery = `
    SELECT 
      TO_CHAR(transaction_date, ${timeGroupFormat}) AS period, 
      SUM(amount) AS regular_expenses
    FROM cash_out
    WHERE ${expensesConditions.join(" AND ")}
    GROUP BY period
  `;
  const expensesRes = await pool.query(expensesQuery, expensesValues);
  const regularExpensesMap = {};
  expensesRes.rows.forEach(r => {
    regularExpensesMap[r.period] = Math.round(Number(r.regular_expenses || 0) * 100) / 100;
  });

  const debtPaymentsMap = {};
  if (isIncludeDebts) {
    // Include ONLY actual treasury debt payment vouchers (cash_out entry_type = 'debt_payment'),
    // excluding personal/external bank transfers that did not come out of store treasuries.
    const debtConditions = ["entry_type = 'debt_payment'"];
    const debtValues = [];
    let dIdx = 1;
    if (activeChartInvoiceType === 'retail') {
      debtConditions.push(`branch_id = $${dIdx++}`);
      debtValues.push(1);
    } else if (activeChartInvoiceType === 'wholesale') {
      debtConditions.push(`branch_id = $${dIdx++}`);
      debtValues.push(2);
    }
    if (effectiveChartDateFrom) {
      debtConditions.push(`COALESCE(transaction_date, created_at::date) >= $${dIdx++}::date`);
      debtValues.push(effectiveChartDateFrom);
    }
    if (effectiveChartDateTo) {
      debtConditions.push(`COALESCE(transaction_date, created_at::date) <= $${dIdx++}::date`);
      debtValues.push(effectiveChartDateTo);
    }

    const debtsQuery = `
      SELECT 
        TO_CHAR(COALESCE(transaction_date, created_at::date), ${timeGroupFormat}) AS period,
        SUM(amount) AS debt_payments
      FROM cash_out
      WHERE ${debtConditions.join(" AND ")}
      GROUP BY period
    `;
    const debtsRes = await pool.query(debtsQuery, debtValues);
    debtsRes.rows.forEach(r => {
      debtPaymentsMap[r.period] = Math.round(Number(r.debt_payments || 0) * 100) / 100;
    });
  }

  const expensesMap = {};
  const allPeriodKeys = new Set([...Object.keys(regularExpensesMap), ...Object.keys(debtPaymentsMap)]);
  allPeriodKeys.forEach(period => {
    const reg = regularExpensesMap[period] || 0;
    const debt = debtPaymentsMap[period] || 0;
    expensesMap[period] = Math.round((reg + debt) * 100) / 100;
  });

  const timeline = timelineRes.rows.map(r => {
    const sales = Math.round(Number(r.sales_revenue || 0) * 100) / 100;
    const cost = Math.round(Number(r.cost_of_goods || 0) * 100) / 100;
    return {
      period: r.period,
      sales: sales,
      cost: cost,
      profit: Math.round((sales - cost) * 100) / 100
    };
  });

  // Fill missing periods with zeroes
  let filledTimeline = [];
  const allPeriods = [...timeline.map(t => t.period), ...Object.keys(expensesMap)];
  allPeriods.sort();

  if (allPeriods.length > 0 || (effectiveChartDateFrom && effectiveChartDateTo)) {
    let startDateStr = effectiveChartDateFrom ? String(effectiveChartDateFrom) : allPeriods[0];
    let endDateStr = effectiveChartDateTo ? String(effectiveChartDateTo) : allPeriods[allPeriods.length - 1];

    const isDaily = timeGroupFormat === "'YYYY-MM-DD'";
    const isMonthly = timeGroupFormat === "'YYYY-MM'";
    const isYearly = timeGroupFormat === "'YYYY'";

    const getNextPeriod = (currentStr) => {
      const d = new Date(currentStr + (isYearly ? "-01-01" : isMonthly ? "-01" : "T12:00:00"));
      if (isDaily) d.setDate(d.getDate() + 1);
      if (isMonthly) d.setMonth(d.getMonth() + 1);
      if (isYearly) d.setFullYear(d.getFullYear() + 1);

      let year = d.getFullYear();
      let month = String(d.getMonth() + 1).padStart(2, '0');
      let day = String(d.getDate()).padStart(2, '0');

      if (isDaily) return `${year}-${month}-${day}`;
      if (isMonthly) return `${year}-${month}`;
      return `${year}`;
    };

    let currentPeriod = startDateStr;
    if (isMonthly) currentPeriod = currentPeriod.substring(0, 7);
    if (isYearly) currentPeriod = currentPeriod.substring(0, 4);

    let endPeriod = endDateStr;
    if (isMonthly) endPeriod = endPeriod.substring(0, 7);
    if (isYearly) endPeriod = endPeriod.substring(0, 4);

    const timelineMap = {};
    timeline.forEach(t => timelineMap[t.period] = t);

    let iterations = 0;
    while (currentPeriod <= endPeriod && iterations < 2000) {
      const periodExpenses = expensesMap[currentPeriod] || 0;
      const periodDebts = debtPaymentsMap[currentPeriod] || 0;
      const periodRegular = regularExpensesMap[currentPeriod] || 0;
      if (timelineMap[currentPeriod]) {
        filledTimeline.push({
          ...timelineMap[currentPeriod],
          expenses: periodExpenses,
          debt_payments: periodDebts,
          regular_expenses: periodRegular,
        });
      } else {
        filledTimeline.push({
          period: currentPeriod,
          sales: 0,
          cost: 0,
          profit: 0,
          expenses: periodExpenses,
          debt_payments: periodDebts,
          regular_expenses: periodRegular,
        });
      }
      currentPeriod = getNextPeriod(currentPeriod);
      iterations++;
    }
  } else {
    filledTimeline = timeline.map(t => ({
      ...t,
      expenses: expensesMap[t.period] || 0,
      debt_payments: debtPaymentsMap[t.period] || 0,
      regular_expenses: regularExpensesMap[t.period] || 0,
    }));
  }

  return filledTimeline;
}

/* ===============================
   🏭 تقرير تحليلات وتفاصيل المصانع الشاملة
   عرض الإحصائيات الكاملة، الأرباح، العدادات، المخزون، والشارات
================================ */
// ⚡ Short-TTL in-memory caches for high-speed Manufacturer Analytics & Timeline
const _mfgAnalyticsCache = new Map();
const _mfgTimelineCache = new Map();
let _sysChampCache = { value: null, expiresAt: 0 };

exports.invalidateManufacturerAnalyticsCache = () => {
  _mfgAnalyticsCache.clear();
  _mfgTimelineCache.clear();
};

function _getCachedMap(cache, key) {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  if (hit) cache.delete(key);
  return null;
}

function _setCachedMap(cache, key, data, ttlMs = 20000, maxSize = 60) {
  if (cache.size >= maxSize) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

exports.getManufacturerAnalytics = async (req, res) => {
  try {
    await ensureInvoiceItemsCostPriceColumn();

    const {
      manufacturer,
      branch_id,
      invoice_type,
      date_from,
      date_to,
      search,
      page = 1,
      limit = 50,
      chart_invoice_type,
      timeline_interval,
      chart_date_from,
      chart_date_to,
      only_timeline,
      skip_timeline,
      apply_distribution,
      sort_by = "name",
      sort_order,
      stock_filter = "all",
      include_debts,
      clearance_mode,
      fresh,
    } = req.query;

    const normalizedManufacturer = String(manufacturer || "").trim().toLowerCase();
    const isApplyDistribution = apply_distribution === 'true';
    const isIncludeDebts = include_debts === 'true' || include_debts === true;
    const isSkipTimeline = skip_timeline === 'true';
    const bypassCache = fresh === '1' || fresh === 'true';
    const clearanceMode = normalizeClearanceMode(clearance_mode);
    const clearanceFilterSql = getClearanceConditionSql("iis", clearanceMode);

    // إذا كان المطلوب هو تحديث الرسم البياني الزمني فقط (فائق السرعة ومستقل 100%)
    if (only_timeline === 'true') {
      const tlCacheKey = JSON.stringify({
        normalizedManufacturer, chart_invoice_type, invoice_type,
        chart_date_from, chart_date_to, date_from, date_to,
        timeline_interval, isApplyDistribution, isIncludeDebts, clearanceMode,
      });
      if (!bypassCache) {
        const cachedTl = _getCachedMap(_mfgTimelineCache, tlCacheKey);
        if (cachedTl) return res.json({ timeline: cachedTl });
      }

      const filledTimeline = await getTimelineAnalytics({
        normalizedManufacturer,
        chart_invoice_type,
        invoice_type,
        chart_date_from,
        chart_date_to,
        date_from,
        date_to,
        timeline_interval,
        isApplyDistribution,
        includeDebts: isIncludeDebts,
        clearanceMode,
      });
      _setCachedMap(_mfgTimelineCache, tlCacheKey, filledTimeline, 20000);
      return res.json({ timeline: filledTimeline });
    }

    // ⚡ Check full response cache (instant <2ms on pagination/sort/tab switches)
    const fullCacheKey = JSON.stringify({
      normalizedManufacturer, branch_id, invoice_type, date_from, date_to,
      search: String(search || "").trim(), page: Number(page), limit: Number(limit),
      sort_by, sort_order, stock_filter, isApplyDistribution, clearanceMode,
      isSkipTimeline,
      ...(isSkipTimeline ? {} : { chart_invoice_type, timeline_interval, chart_date_from, chart_date_to, isIncludeDebts }),
    });
    if (!bypassCache) {
      const cachedFull = _getCachedMap(_mfgAnalyticsCache, fullCacheKey);
      if (cachedFull) {
        return res.json(cachedFull);
      }
    }

    // 1. Build all independent queries and run them in PARALLEL (Promise.all) instead of sequentially!
    const hasSpecificMfg = Boolean(normalizedManufacturer && normalizedManufacturer !== "all");

    let productsQuery = `
      SELECT
        p.id,
        p.name,
        p.id AS sku,
        p.manufacturer,
        p.purchase_price,
        p.retail_purchase_price,
        p.retail_price,
        p.wholesale_price,
        p.wholesale_package,
        p.retail_package,
        p.created_at,
        p.is_active,
        COALESCE(p.is_clearance, false) AS is_clearance
      FROM products p
      WHERE (p.is_active IS NOT FALSE OR EXISTS (SELECT 1 FROM stock s WHERE s.product_id = p.id AND s.quantity != 0))
    `;
    const queryParams = [];
    if (hasSpecificMfg) {
      productsQuery += ` AND LOWER(TRIM(p.manufacturer)) = LOWER(TRIM($1))`;
      queryParams.push(normalizedManufacturer);
    }
    productsQuery += ` ORDER BY p.name ASC`;

    let stockWhere = "WHERE 1=1";
    const stockValues = [];
    let stockIdx = 1;
    if (hasSpecificMfg) {
      stockWhere += ` AND s.product_id IN (SELECT id FROM products WHERE LOWER(TRIM(manufacturer)) = LOWER(TRIM($${stockIdx++})))`;
      stockValues.push(normalizedManufacturer);
    }
    if (branch_id) {
      stockWhere += ` AND s.warehouse_id = $${stockIdx++}`;
      stockValues.push(Number(branch_id));
    }
    const stockQuery = `
      SELECT
        s.product_id,
        COALESCE(SUM(s.quantity), 0) AS current_stock,
        COALESCE(SUM(CASE WHEN s.warehouse_id = 1 THEN s.quantity ELSE 0 END), 0) AS retail_stock,
        COALESCE(SUM(CASE WHEN s.warehouse_id = 2 THEN s.quantity ELSE 0 END), 0) AS wholesale_stock
      FROM stock s
      ${stockWhere}
      GROUP BY s.product_id
    `;

    // 3. Sales & profit per product from invoice_items + invoices
    const salesValues = [];
    let idx = 1;
    let manufacturerCondition = "WHERE (p.is_active IS NOT FALSE OR EXISTS (SELECT 1 FROM stock s WHERE s.product_id = p.id AND s.quantity != 0))";
    if (hasSpecificMfg) {
      manufacturerCondition += ` AND LOWER(TRIM(p.manufacturer)) = LOWER(TRIM($${idx++}))`;
      salesValues.push(normalizedManufacturer);
    }

    const invoiceConditions = [
      "i.movement_type = 'sale'",
      "i.is_void IS NOT TRUE"
    ];
    if (branch_id) {
      invoiceConditions.push(`i.branch_id = $${idx++}`);
      salesValues.push(Number(branch_id));
    }
    if (invoice_type) {
      invoiceConditions.push(`i.invoice_type = $${idx++}`);
      salesValues.push(invoice_type);
    }
    if (date_from) {
      invoiceConditions.push(`COALESCE(i.invoice_date::date, i.created_at::date) >= $${idx++}::date`);
      salesValues.push(date_from);
    }
    if (date_to) {
      invoiceConditions.push(`COALESCE(i.invoice_date::date, i.created_at::date) <= $${idx++}::date`);
      salesValues.push(date_to);
    }

    // 4. Purchases query
    let purchaseWhere = `
      WHERE i.movement_type = 'purchase'
        AND i.is_void IS NOT TRUE
        AND COALESCE(ii.is_return, false) IS NOT TRUE
    `;
    const purchaseValues = [];
    let purchaseIdx = 1;
    if (branch_id) {
      purchaseWhere += ` AND i.branch_id = $${purchaseIdx++}`;
      purchaseValues.push(Number(branch_id));
    }
    if (hasSpecificMfg) {
      purchaseWhere += ` AND ii.product_id IN (SELECT id FROM products WHERE LOWER(TRIM(manufacturer)) = LOWER(TRIM($${purchaseIdx++})))`;
      purchaseValues.push(normalizedManufacturer);
    }
    const purchaseQuery = `
      SELECT
        ii.product_id,
        SUM(COALESCE(ii.quantity, 0)) AS purchased_qty,
        SUM(CASE WHEN i.branch_id = 1 THEN COALESCE(ii.quantity, 0) ELSE 0 END) AS retail_purchased,
        SUM(CASE WHEN i.branch_id = 2 THEN COALESCE(ii.quantity, 0) ELSE 0 END) AS wholesale_purchased
      FROM invoice_items ii
      JOIN invoices i ON i.id = ii.invoice_id
      ${purchaseWhere}
      GROUP BY ii.product_id
    `;

    // 4.5 Variants query
    let variantsWhere = "WHERE 1=1";
    const variantsValues = [];
    if (hasSpecificMfg) {
      variantsWhere += ` AND product_id IN (SELECT id FROM products WHERE LOWER(TRIM(manufacturer)) = LOWER(TRIM($1)))`;
      variantsValues.push(normalizedManufacturer);
    }
    const variantsQuery = `SELECT product_id, purchase_price, retail_purchase_price FROM product_variants ${variantsWhere}`;

    const salesQuery = `
      WITH selected_products AS (
        SELECT p.id AS product_id
        FROM products p
        ${manufacturerCondition}
      ),
      invoice_scope AS (
        SELECT 
          i.id AS invoice_id, 
          i.branch_id, 
          i.invoice_type, 
          COALESCE(i.invoice_date::date, i.created_at::date) AS invoice_date, 
          COALESCE(i.total, 0) AS invoice_total,
          COALESCE(i.apply_items_discount, true) AS apply_items_discount
        FROM invoices i
        WHERE ${invoiceConditions.join(" AND ")}
      ),
      selected_invoice_ids AS (
        SELECT DISTINCT ii.invoice_id
        FROM invoice_items ii
        JOIN selected_products sp ON sp.product_id = ii.product_id
        JOIN invoice_scope inv ON inv.invoice_id = ii.invoice_id
      ),
      invoice_items_scoped AS (
        SELECT
          ii.invoice_id,
          ii.product_id,
          COALESCE(ii.is_clearance, false) AS is_clearance,
          ii.quantity, ii.price, ii.discount, ii.total, ii.is_return, ii.cost_price,
          inv.branch_id, inv.invoice_type, inv.invoice_date, inv.invoice_total, inv.apply_items_discount,
          p.purchase_price, p.retail_purchase_price,
          CASE
            WHEN COALESCE(inv.apply_items_discount, true) = false THEN
              CASE WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
              ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0)) END
            ELSE
              CASE WHEN COALESCE(ii.is_return, false)
                THEN -COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0)))
              ELSE COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))) END
          END AS signed_item_total,
          SUM(
            CASE
              WHEN COALESCE(inv.apply_items_discount, true) = false THEN
                CASE WHEN COALESCE(ii.is_return, false) THEN -(COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0))
                ELSE (COALESCE(ii.quantity, 0) * COALESCE(ii.price, 0)) END
              ELSE
                CASE WHEN COALESCE(ii.is_return, false)
                  THEN -COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0)))
                ELSE COALESCE(ii.total, COALESCE(ii.quantity, 0) * (COALESCE(ii.price, 0) - COALESCE(ii.discount, 0))) END
            END
          ) OVER (PARTITION BY ii.invoice_id) AS invoice_items_total
        FROM invoice_scope inv
        JOIN selected_invoice_ids sii ON sii.invoice_id = inv.invoice_id
        JOIN invoice_items ii ON ii.invoice_id = inv.invoice_id
        JOIN products p ON p.id = ii.product_id
      )
      SELECT
        iis.product_id,
        COUNT(DISTINCT iis.invoice_id) FILTER (WHERE ${clearanceFilterSql}) AS invoices_count,
        MIN(iis.invoice_date) FILTER (WHERE ${clearanceFilterSql}) AS first_sale_date,
        MAX(iis.invoice_date) FILTER (WHERE ${clearanceFilterSql}) AS last_sale_date,
        COALESCE(SUM(
          CASE WHEN COALESCE(iis.is_return, false) THEN -COALESCE(iis.quantity, 0)
          ELSE COALESCE(iis.quantity, 0) END
        ) FILTER (WHERE ${clearanceFilterSql}), 0) AS signed_sold_quantity,
        COALESCE(SUM(
          CASE WHEN iis.branch_id = 1 THEN (CASE WHEN COALESCE(iis.is_return, false) THEN -COALESCE(iis.quantity, 0) ELSE COALESCE(iis.quantity, 0) END)
          ELSE 0 END
        ) FILTER (WHERE ${clearanceFilterSql}), 0) AS retail_sold_quantity,
        COALESCE(SUM(
          CASE WHEN iis.branch_id = 2 THEN (CASE WHEN COALESCE(iis.is_return, false) THEN -COALESCE(iis.quantity, 0) ELSE COALESCE(iis.quantity, 0) END)
          ELSE 0 END
        ) FILTER (WHERE ${clearanceFilterSql}), 0) AS wholesale_sold_quantity,
        COALESCE(SUM(
          CASE 
            WHEN ${isApplyDistribution ? 'true' : 'false'} THEN
              CASE
                WHEN iis.invoice_items_total = 0 THEN iis.signed_item_total
                ELSE iis.signed_item_total - ((iis.invoice_items_total - iis.invoice_total) * (iis.signed_item_total / iis.invoice_items_total))
              END
            ELSE
              iis.signed_item_total
          END
        ) FILTER (WHERE ${clearanceFilterSql}), 0) AS signed_sales_total,
        COALESCE(SUM(
          CASE WHEN COALESCE(iis.is_return, false)
            THEN -(COALESCE(iis.quantity, 0) * COALESCE(iis.price, 0))
          ELSE (COALESCE(iis.quantity, 0) * COALESCE(iis.price, 0)) END
        ) FILTER (WHERE ${clearanceFilterSql}), 0) AS signed_gross_sales,
        COALESCE(SUM(
          CASE
            WHEN COALESCE(iis.apply_items_discount, true) = false THEN 0
            WHEN COALESCE(iis.is_return, false)
              THEN -(COALESCE(iis.quantity, 0) * COALESCE(iis.discount, 0))
            ELSE (COALESCE(iis.quantity, 0) * COALESCE(iis.discount, 0)) END
        ) FILTER (WHERE ${clearanceFilterSql}), 0) AS signed_item_discounts,
        COALESCE(SUM(
          CASE WHEN COALESCE(iis.is_return, false)
            THEN -(COALESCE(iis.quantity, 0) * COALESCE(iis.cost_price, CASE WHEN iis.invoice_type = 'retail' THEN COALESCE(iis.retail_purchase_price, iis.purchase_price, 0) ELSE COALESCE(iis.purchase_price, 0) END))
          ELSE COALESCE(iis.quantity, 0) * COALESCE(iis.cost_price, CASE WHEN iis.invoice_type = 'retail' THEN COALESCE(iis.retail_purchase_price, iis.purchase_price, 0) ELSE COALESCE(iis.purchase_price, 0) END) END
        ) FILTER (WHERE ${clearanceFilterSql}), 0) AS total_cost,
        COALESCE(SUM(
          CASE WHEN COALESCE(iis.is_return, false) THEN -COALESCE(iis.quantity, 0)
          ELSE COALESCE(iis.quantity, 0) END
        ) FILTER (WHERE iis.is_clearance = true), 0) AS clearance_sold_quantity,
        COALESCE(SUM(
          CASE 
            WHEN ${isApplyDistribution ? 'true' : 'false'} THEN
              CASE
                WHEN iis.invoice_items_total = 0 THEN iis.signed_item_total
                ELSE iis.signed_item_total - ((iis.invoice_items_total - iis.invoice_total) * (iis.signed_item_total / iis.invoice_items_total))
              END
            ELSE
              iis.signed_item_total
          END
        ) FILTER (WHERE iis.is_clearance = true), 0) AS clearance_sales_total
      FROM invoice_items_scoped iis
      JOIN selected_products sp ON sp.product_id = iis.product_id
      GROUP BY iis.product_id
    `;
    
    // ⚡ Execute ALL independent queries simultaneously via Promise.all!
    const sysChampPromise =
      _sysChampCache.expiresAt > Date.now()
        ? Promise.resolve({ cached: true, id: _sysChampCache.value })
        : pool
            .query(
              `SELECT ii.product_id, SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END) AS total_sold
               FROM invoice_items ii
               JOIN invoices i ON i.id = ii.invoice_id
               WHERE i.movement_type = 'sale' AND i.is_void IS NOT TRUE
               GROUP BY ii.product_id
               ORDER BY total_sold DESC
               LIMIT 1`,
            )
            .then((r) => {
              const id = r.rows.length > 0 ? Number(r.rows[0].product_id) : null;
              _sysChampCache = { value: id, expiresAt: Date.now() + 5 * 60 * 1000 };
              return { cached: false, id };
            });

    const timelinePromise = isSkipTimeline
      ? Promise.resolve([])
      : getTimelineAnalytics({
          normalizedManufacturer,
          chart_invoice_type,
          invoice_type,
          chart_date_from,
          chart_date_to,
          date_from,
          date_to,
          timeline_interval,
          isApplyDistribution,
          includeDebts: isIncludeDebts,
          clearanceMode,
        });

    const [
      productsRes,
      stockRes,
      salesRes,
      filledTimeline,
      purchaseRes,
      variantsRes,
      sysChampResult,
    ] = await Promise.all([
      pool.query(productsQuery, queryParams),
      pool.query(stockQuery, stockValues),
      pool.query(salesQuery, salesValues),
      timelinePromise,
      pool.query(purchaseQuery, purchaseValues),
      pool.query(variantsQuery, variantsValues),
      sysChampPromise,
    ]);

    if (productsRes.rows.length === 0) {
      return res.json({
        summary: {
          manufacturer: manufacturer,
          total_products_count: 0,
          total_acquired_qty: 0,
          total_acquired_cost: 0,
          total_sold_qty: 0,
          total_sales_amount: 0,
          total_cost_of_goods_sold: 0,
          total_net_profit: 0,
          profit_margin_percent: 0,
          total_clearance_sold_qty: 0,
          total_clearance_sales_amount: 0,
          current_stock_qty: 0,
          current_stock_valuation_cost: 0,
          sell_through_percent: 0,
          remaining_stock_percent: 0,
          is_date_filtered: Boolean(date_from || date_to),
        },
        champions: {},
        products: [],
        timeline: filledTimeline,
        pagination: { page: 1, limit: Number(limit), total_pages: 0, total_items: 0 },
      });
    }

    const stockMap = {};
    for (const row of stockRes.rows) {
      stockMap[row.product_id] = {
        total: Number(row.current_stock || 0),
        retail: Number(row.retail_stock || 0),
        wholesale: Number(row.wholesale_stock || 0),
      };
    }

    const salesMap = {};
    for (const row of salesRes.rows) {
      salesMap[row.product_id] = {
        invoices_count: Number(row.invoices_count || 0),
        first_sale_date: row.first_sale_date,
        last_sale_date: row.last_sale_date,
        sold_quantity: Number(row.signed_sold_quantity || 0),
        retail_sold: Number(row.retail_sold_quantity || 0),
        wholesale_sold: Number(row.wholesale_sold_quantity || 0),
        sales_total: Number(row.signed_sales_total || 0),
        gross_sales: Number(row.signed_gross_sales || 0),
        item_discounts: Number(row.signed_item_discounts || 0),
        total_cost: Number(row.total_cost || 0),
        clearance_sold_quantity: Number(row.clearance_sold_quantity || 0),
        clearance_sales_total: Number(row.clearance_sales_total || 0),
      };
    }

    const purchaseMap = {};
    for (const row of purchaseRes.rows) {
      purchaseMap[row.product_id] = {
        total: Number(row.purchased_qty || 0),
        retail: Number(row.retail_purchased || 0),
        wholesale: Number(row.wholesale_purchased || 0),
      };
    }

    const variantCostMap = {};
    for (const v of variantsRes.rows) {
      const vRetailCost = Number(v.retail_purchase_price || 0);
      const vWholesaleCost = Number(v.purchase_price || 0);
      const chosenCost = branch_id == 2
        ? (vWholesaleCost > 0 ? vWholesaleCost : vRetailCost)
        : (vRetailCost > 0 ? vRetailCost : vWholesaleCost);

      if (!variantCostMap[v.product_id] || variantCostMap[v.product_id] === 0) {
        variantCostMap[v.product_id] = chosenCost;
      }
    }

    const systemChampionId = sysChampResult.id;

    // 6. Aggregate & Build rows per product
    let totalAcquiredQty = 0;
    let totalAcquiredCost = 0;
    let totalSoldQty = 0;
    let totalGrossSales = 0;
    let totalItemDiscounts = 0;
    let totalSalesAmount = 0;
    let totalCostOfGoodsSold = 0;
    let totalNetProfit = 0;
    let totalClearanceSoldQty = 0;
    let totalClearanceSalesAmount = 0;
    let currentStockQty = 0;
    let currentStockValuationCost = 0;
    let activeStockValuationCost = 0;
    let inactiveStockValuationCost = 0;
    let factoryTopQtyId = null;
    let maxQty = -Infinity;
    let factoryTopSalesId = null;
    let maxSales = -Infinity;
    let factoryTopProfitId = null;
    let maxProfit = -Infinity;

    let allProductRows = productsRes.rows.map((p) => {
      const stockData = stockMap[p.id] || { total: 0, retail: 0, wholesale: 0 };
      const stockQty = stockData.total;
      const sales = salesMap[p.id] || {
        invoices_count: 0,
        first_sale_date: null,
        last_sale_date: null,
        sold_quantity: 0,
        retail_sold: 0,
        wholesale_sold: 0,
        sales_total: 0,
        gross_sales: 0,
        item_discounts: 0,
        total_cost: 0,
        clearance_sold_quantity: 0,
        clearance_sales_total: 0,
      };
      const purchasedData = purchaseMap[p.id] || { total: 0, retail: 0, wholesale: 0 };
      const purchasedQty = purchasedData.total;

      // Base unit cost price for current stock valuation
      const pRetailCost = Number(p.retail_purchase_price || 0);
      const pWholesaleCost = Number(p.purchase_price || 0);
      const variantCost = Number(variantCostMap[p.id] || 0);

      let currentUnitCost = 0;
      let localStockValuationCost = 0;
      let acquiredQty = 0;
      let acquiredCost = 0;

      if (branch_id == 1 || invoice_type === 'retail') {
        currentUnitCost = pRetailCost > 0 ? pRetailCost : (pWholesaleCost > 0 ? pWholesaleCost : variantCost);
        localStockValuationCost = stockQty * currentUnitCost;
        acquiredQty = Math.max(stockQty + Math.max(0, sales.sold_quantity), purchasedQty);
        acquiredCost = acquiredQty * currentUnitCost;
      } else if (branch_id == 2 || invoice_type === 'wholesale') {
        currentUnitCost = pWholesaleCost > 0 ? pWholesaleCost : (pRetailCost > 0 ? pRetailCost : variantCost);
        localStockValuationCost = stockQty * currentUnitCost;
        acquiredQty = Math.max(stockQty + Math.max(0, sales.sold_quantity), purchasedQty);
        acquiredCost = acquiredQty * currentUnitCost;
      } else {
        const retailUnitCost = pRetailCost > 0 ? pRetailCost : (pWholesaleCost > 0 ? pWholesaleCost : variantCost);
        const wholesaleUnitCost = pWholesaleCost > 0 ? pWholesaleCost : (pRetailCost > 0 ? pRetailCost : variantCost);
        
        const retailAcquired = Math.max(stockData.retail + Math.max(0, sales.retail_sold), purchasedData.retail);
        const wholesaleAcquired = Math.max(stockData.wholesale + Math.max(0, sales.wholesale_sold), purchasedData.wholesale);
        
        localStockValuationCost = (stockData.retail * retailUnitCost) + (stockData.wholesale * wholesaleUnitCost);
        acquiredQty = retailAcquired + wholesaleAcquired;
        acquiredCost = (retailAcquired * retailUnitCost) + (wholesaleAcquired * wholesaleUnitCost);
        
        // Default display cost for "all" is wholesale
        currentUnitCost = wholesaleUnitCost;
      }

      // Base unit selling price on system
      const pRetailSell = Number(p.retail_price || 0);
      const pWholesaleSell = Number(p.wholesale_price || 0);
      let currentSellingPrice = 0;
      if (branch_id == 2 || invoice_type === 'wholesale') {
        currentSellingPrice = pWholesaleSell > 0 ? pWholesaleSell : pRetailSell;
      } else {
        currentSellingPrice = pRetailSell > 0 ? pRetailSell : pWholesaleSell;
      }

      const netProfit = sales.sales_total - sales.total_cost;
      const profitMarginPercent = sales.sales_total > 0 ? (netProfit / sales.sales_total) * 100 : 0;
      const stockValuationCost = Math.max(0, localStockValuationCost);
      const sellThroughPercent = acquiredQty > 0 ? (sales.sold_quantity / acquiredQty) * 100 : 0;

      // Global totals accumulators
      totalAcquiredQty += acquiredQty;
      totalAcquiredCost += acquiredCost;
      totalSoldQty += sales.sold_quantity;
      totalGrossSales += sales.gross_sales;
      totalItemDiscounts += sales.item_discounts;
      totalSalesAmount += sales.sales_total;
      totalCostOfGoodsSold += sales.total_cost;
      totalNetProfit += netProfit;
      totalClearanceSoldQty += Number(sales.clearance_sold_quantity || 0);
      totalClearanceSalesAmount += Number(sales.clearance_sales_total || 0);
      currentStockQty += stockQty;
      currentStockValuationCost += stockValuationCost;
      if (p.is_active !== false) {
        activeStockValuationCost += stockValuationCost;
      } else {
        inactiveStockValuationCost += stockValuationCost;
      }

      // Track Factory Champions
      if (sales.sold_quantity > maxQty && sales.sold_quantity > 0) {
        maxQty = sales.sold_quantity;
        factoryTopQtyId = p.id;
      }
      if (sales.sales_total > maxSales && sales.sales_total > 0) {
        maxSales = sales.sales_total;
        factoryTopSalesId = p.id;
      }
      if (netProfit > maxProfit && netProfit > 0) {
        maxProfit = netProfit;
        factoryTopProfitId = p.id;
      }

      const packageLabel = [p.wholesale_package, p.retail_package].filter(Boolean).join(" / ") || "1 قطعة";

      const avgSellingPrice = sales.sold_quantity > 0 ? sales.sales_total / sales.sold_quantity : 0;

      return {
        product_id: p.id,
        product_name: p.name,
        sku: p.id ? `PROD-${p.id}` : `-`,
        manufacturer_name: p.manufacturer,
        package_name: packageLabel,
        product_created_at: p.created_at,
        first_sale_date: sales.first_sale_date,
        last_sale_date: sales.last_sale_date,
        invoices_count: sales.invoices_count,
        total_acquired_qty: acquiredQty,
        sold_quantity: sales.sold_quantity,
        current_stock_qty: stockQty,
        purchase_price: currentUnitCost,
        selling_price: currentSellingPrice,
        avg_selling_price: Math.round(avgSellingPrice * 100) / 100,
        sales_total: Math.round(sales.sales_total * 100) / 100,
        gross_sales: Math.round(sales.gross_sales * 100) / 100,
        item_discounts: Math.round(sales.item_discounts * 100) / 100,
        total_cost: Math.round(sales.total_cost * 100) / 100,
        net_profit: Math.round(netProfit * 100) / 100,
        profit_margin_percent: Math.round(profitMarginPercent * 100) / 100,
        current_stock_value: Math.round(stockValuationCost * 100) / 100,
        sell_through_percent: Math.round(sellThroughPercent * 100) / 100,
        is_low_stock: stockQty <= 5,
        is_active: p.is_active !== false,
        is_clearance: Boolean(p.is_clearance),
        clearance_sold_quantity: Number(sales.clearance_sold_quantity || 0),
        clearance_sales_total: Math.round(Number(sales.clearance_sales_total || 0) * 100) / 100,
      };
    });

    // Filter out products with zero activity across all tracked metrics
    allProductRows = allProductRows.filter(
      (row) => row.total_acquired_qty !== 0 || row.sold_quantity !== 0 || row.current_stock_qty !== 0 || row.clearance_sold_quantity !== 0
    );

    // Apply search filter if search term provided
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      allProductRows = allProductRows.filter(
        (row) =>
          row.product_name.toLowerCase().includes(q) ||
          String(row.sku).toLowerCase().includes(q)
      );
    }

    // Apply stock & sales activity filters
    if (stock_filter && stock_filter !== "all") {
      switch (stock_filter) {
        case "in_stock":
          allProductRows = allProductRows.filter((r) => r.current_stock_qty > 0);
          break;
        case "out_of_stock":
          allProductRows = allProductRows.filter((r) => r.current_stock_qty <= 0);
          break;
        case "low_stock":
          allProductRows = allProductRows.filter((r) => r.current_stock_qty > 0 && r.current_stock_qty <= 5);
          break;
        case "negative_stock":
          allProductRows = allProductRows.filter((r) => r.current_stock_qty < 0);
          break;
        case "sold_only":
          allProductRows = allProductRows.filter((r) => r.sold_quantity > 0);
          break;
        case "stagnant":
          allProductRows = allProductRows.filter((r) => r.sold_quantity === 0);
          break;
        case "stagnant_in_stock":
          allProductRows = allProductRows.filter((r) => r.sold_quantity === 0 && r.current_stock_qty > 0);
          break;
        case "profitable":
          allProductRows = allProductRows.filter((r) => r.net_profit > 0);
          break;
        case "loss_or_zero":
          allProductRows = allProductRows.filter((r) => r.net_profit <= 0);
          break;
      }
    }

    // Determine sort direction (default: name -> asc, numeric metrics -> desc)
    const effectiveSortOrder = sort_order
      ? String(sort_order).toLowerCase()
      : (sort_by === "name" ? "asc" : "desc");
    const isDesc = effectiveSortOrder === "desc";

    // Smart multi-criteria sorting across the entire list before pagination
    allProductRows.sort((a, b) => {
      let valA = 0;
      let valB = 0;

      switch (sort_by) {
        case "sold_qty":
          valA = Number(a.sold_quantity || 0);
          valB = Number(b.sold_quantity || 0);
          break;
        case "sales_total":
          valA = Number(a.sales_total || 0);
          valB = Number(b.sales_total || 0);
          break;
        case "profit":
          valA = Number(a.net_profit || 0);
          valB = Number(b.net_profit || 0);
          break;
        case "margin":
          valA = Number(a.profit_margin_percent || 0);
          valB = Number(b.profit_margin_percent || 0);
          break;
        case "stock_qty":
          valA = Number(a.current_stock_qty || 0);
          valB = Number(b.current_stock_qty || 0);
          break;
        case "stock_value":
          valA = Number(a.current_stock_value || 0);
          valB = Number(b.current_stock_value || 0);
          break;
        case "acquired_qty":
          valA = Number(a.total_acquired_qty || 0);
          valB = Number(b.total_acquired_qty || 0);
          break;
        case "total_cost":
          valA = Number(a.total_cost || 0);
          valB = Number(b.total_cost || 0);
          break;
        case "selling_price":
          valA = Number(a.selling_price || 0);
          valB = Number(b.selling_price || 0);
          break;
        case "purchase_price":
          valA = Number(a.purchase_price || 0);
          valB = Number(b.purchase_price || 0);
          break;
        case "avg_selling_price":
          valA = Number(a.avg_selling_price || 0);
          valB = Number(b.avg_selling_price || 0);
          break;
        case "name":
        default:
          return isDesc
            ? b.product_name.localeCompare(a.product_name, "ar")
            : a.product_name.localeCompare(b.product_name, "ar");
      }

      if (valA === valB) {
        return a.product_name.localeCompare(b.product_name, "ar");
      }
      return isDesc ? valB - valA : valA - valB;
    });

    // Global summary totals
    const overallProfitMargin = totalSalesAmount > 0 ? (totalNetProfit / totalSalesAmount) * 100 : 0;
    const overallSellThrough = totalAcquiredQty > 0 ? (totalSoldQty / totalAcquiredQty) * 100 : 0;
    const overallRemainingPercent = totalAcquiredQty > 0 ? (currentStockQty / totalAcquiredQty) * 100 : 0;
    const overallAvgSoldUnitPrice = totalSoldQty > 0 ? totalSalesAmount / totalSoldQty : 0;

    // Apply pagination to products list
    const currentPage = Math.max(1, Number(page) || 1);
    const pageSize = Math.max(1, Math.min(Number(limit) || 50, 100));
    const totalItems = allProductRows.length;
    const totalPages = Math.ceil(totalItems / pageSize);
    const paginatedProducts = allProductRows.slice((currentPage - 1) * pageSize, currentPage * pageSize);

    const responsePayload = {
      summary: {
        manufacturer: manufacturer,
        total_products_count: allProductRows.length,
        total_acquired_qty: totalAcquiredQty,
        total_acquired_cost: Math.round(totalAcquiredCost * 100) / 100,
        total_sold_qty: totalSoldQty,
        total_gross_sales: Math.round(totalGrossSales * 100) / 100,
        total_item_discounts: Math.round(totalItemDiscounts * 100) / 100,
        total_sales_amount: Math.round(totalSalesAmount * 100) / 100,
        avg_sold_unit_price: Math.round(overallAvgSoldUnitPrice * 100) / 100,
        total_cost_of_goods_sold: Math.round(totalCostOfGoodsSold * 100) / 100,
        total_net_profit: Math.round(totalNetProfit * 100) / 100,
        profit_margin_percent: Math.round(overallProfitMargin * 100) / 100,
        total_clearance_sold_qty: totalClearanceSoldQty,
        total_clearance_sales_amount: Math.round(totalClearanceSalesAmount * 100) / 100,
        current_stock_qty: currentStockQty,
        current_stock_valuation_cost: Math.round(currentStockValuationCost * 100) / 100,
        active_stock_value: Math.round(activeStockValuationCost * 100) / 100,
        inactive_stock_value: Math.round(inactiveStockValuationCost * 100) / 100,
        sell_through_percent: Math.round(overallSellThrough * 100) / 100,
        remaining_stock_percent: Math.round(overallRemainingPercent * 100) / 100,
        is_date_filtered: Boolean(date_from || date_to),
      },
      champions: {
        system_champion_product_id: systemChampionId,
        factory_top_qty_product_id: factoryTopQtyId,
        factory_top_sales_product_id: factoryTopSalesId,
        factory_top_profit_product_id: factoryTopProfitId,
      },
      products: paginatedProducts,
      timeline: filledTimeline,
      pagination: {
        page: currentPage,
        limit: pageSize,
        total_pages: totalPages,
        total_items: totalItems,
      },
    };
    _setCachedMap(_mfgAnalyticsCache, fullCacheKey, responsePayload, 20000);
    res.json(responsePayload);
  } catch (err) {
    console.error("MANUFACTURER ANALYTICS ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* ===============================
   🚨 مراقب الأرصدة (Watchdog)
   يكتشف التضارب بين حركات المخزون وجدول الأرصدة
================================ */
exports.getStockWatchdog = async (req, res) => {
  try {
    const io = req.app.get("io");
    const { warehouse_id, branch_id } = req.query;
    const targetBranch = warehouse_id || branch_id;

    if (req.query.force === "true") {
      const freshData = await stockWatchdogService.runAudit({ io, force: true });
      if (targetBranch) {
        const filtered = freshData.anomalies.filter(
          (a) => Number(a.warehouse_id) === Number(targetBranch)
        );
        return res.json({
          ...freshData,
          anomalies: filtered,
          count: filtered.length,
          has_anomalies: filtered.length > 0,
        });
      }
      return res.json(freshData);
    }

    // Instant 0.1ms retrieval from server memory
    const status = stockWatchdogService.getAnomalies();
    if (targetBranch) {
      const filtered = status.anomalies.filter(
        (a) => Number(a.warehouse_id) === Number(targetBranch)
      );
      return res.json({
        ...status,
        anomalies: filtered,
        count: filtered.length,
        has_anomalies: filtered.length > 0,
      });
    }

    res.json(status);
  } catch (err) {
    console.error("STOCK WATCHDOG ERROR:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
};

/* ===============================
   ⚡ تسوية ومطابقة الأرصدة تلقائياً
   تحديث جدول stock ليطابق دفتر الحركات الفعلي stock_movements
================================ */
exports.reconcileStockWatchdog = async (req, res) => {
  try {
    const io = req.app.get("io");
    const { warehouse_id } = req.body || {};
    const adminUser = req.user ? (req.user.name || req.user.username || `User #${req.user.id}`) : "Admin";

    const result = await stockWatchdogService.reconcileStock({
      warehouseId: warehouse_id ? Number(warehouse_id) : null,
      io,
      adminName: adminUser,
    });

    res.json(result);
  } catch (err) {
    console.error("RECONCILE STOCK WATCHDOG ERROR:", err);
    res.status(500).json({ error: "Failed to reconcile stock", details: err.message });
  }
};

