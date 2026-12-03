/**
 * Glass System — Clearance & Tiered Promotions Engine (Service)
 * Supports branch-scoped offers (Branch 1 = Retail Showroom, Branch 2 = Wholesale Main Warehouse):
 *  - FIXED_PROMO: Fixed promotional price (e.g. Retail dead stock)
 *  - TIERED_QTY: Quantity price ladder (e.g. Wholesale 1-4 / 5-15 / 20+)
 *  - BUNDLE_ADDON: Cross-bundle unlock when trigger product or min invoice total is met
 * Enforces strict server-side guardrails (cash_only, no_extra_discount, no_return, floor price)
 * and auto-disables offers when branch stock hits 0 so future restocks never sell at old clearance prices.
 */

let schemaReadyPromise = null;
const activeMapCache = new Map(); // branchId -> { ts, data }
const ACTIVE_MAP_TTL_MS = 15000;

function invalidateClearanceCache(branchId = null) {
  if (branchId != null) {
    activeMapCache.delete(Number(branchId));
  } else {
    activeMapCache.clear();
  }
}

async function ensureClearanceOffersSchema(pool) {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS product_clearance_offers (
          id SERIAL PRIMARY KEY,
          product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          branch_id INTEGER NOT NULL,
          offer_type VARCHAR(30) NOT NULL DEFAULT 'FIXED_PROMO',
          promo_price NUMERIC(12, 2),
          tiers JSONB NOT NULL DEFAULT '[]'::jsonb,
          bundle_config JSONB,
          original_price_snapshot NUMERIC(12, 2),
          cost_snapshot NUMERIC(12, 2),
          floor_price NUMERIC(12, 2),
          cash_only BOOLEAN NOT NULL DEFAULT true,
          no_extra_discount BOOLEAN NOT NULL DEFAULT true,
          no_return BOOLEAN NOT NULL DEFAULT true,
          auto_disable_on_zero_stock BOOLEAN NOT NULL DEFAULT true,
          commission_type VARCHAR(20) NOT NULL DEFAULT 'none',
          commission_value NUMERIC(10, 2) NOT NULL DEFAULT 0,
          initial_stock_qty INTEGER NOT NULL DEFAULT 0,
          starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          ends_at TIMESTAMPTZ,
          is_active BOOLEAN NOT NULL DEFAULT true,
          notes TEXT,
          created_by INTEGER,
          created_by_name VARCHAR(120),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_clearance_active_product_branch
          ON product_clearance_offers (product_id, branch_id)
          WHERE is_active = true;
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_clearance_branch_active
          ON product_clearance_offers (branch_id, is_active);
      `);
      await pool.query(
        `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS clearance_offer_id INTEGER`,
      );
      await pool.query(
        `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS clearance_original_price NUMERIC(12, 2)`,
      );
      await pool.query(
        `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS clearance_commission NUMERIC(12, 2) NOT NULL DEFAULT 0`,
      );
      await pool.query(
        `ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS clearance_no_return BOOLEAN NOT NULL DEFAULT false`,
      );
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  return schemaReadyPromise;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeTiers(rawTiers) {
  if (!Array.isArray(rawTiers)) return [];
  const cleaned = rawTiers
    .map((t) => ({
      min_qty: Math.max(1, Math.floor(Number(t.min_qty) || 1)),
      max_qty:
        t.max_qty === null || t.max_qty === undefined || t.max_qty === ""
          ? null
          : Math.max(1, Math.floor(Number(t.max_qty))),
      unit_price: round2(t.unit_price),
    }))
    .filter((t) => Number.isFinite(t.unit_price) && t.unit_price > 0)
    .sort((a, b) => a.min_qty - b.min_qty);

  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i].max_qty !== null && cleaned[i].max_qty < cleaned[i].min_qty) {
      throw Object.assign(
        new Error(`الشريحة رقم ${i + 1}: الحد الأقصى للكمية أصغر من الحد الأدنى`),
        { statusCode: 400 },
      );
    }
    if (i > 0) {
      const prev = cleaned[i - 1];
      if (prev.max_qty === null || cleaned[i].min_qty <= prev.max_qty) {
        throw Object.assign(
          new Error(`يوجد تداخل في كميات الشرائح بين الشريحة ${i} والشريحة ${i + 1}`),
          { statusCode: 400 },
        );
      }
    }
  }
  return cleaned;
}

function isOfferCurrentlyValid(offer, now = new Date()) {
  if (!offer || !offer.is_active) return false;
  if (offer.ends_at && new Date(offer.ends_at).getTime() < now.getTime()) {
    return false;
  }
  return true;
}

/**
 * Pure deterministic price resolver (exact parity with frontend lib/clearance-pricing.ts).
 */
function resolveOfferPrice(offer, qty, invoiceItems = []) {
  if (!isOfferCurrentlyValid(offer)) {
    return { applies: false };
  }
  const numericQty = Math.max(0, Number(qty) || 0);
  if (numericQty <= 0) return { applies: false };

  const offerType = String(offer.offer_type || "FIXED_PROMO").toUpperCase();

  if (offerType === "TIERED_QTY") {
    const tiers = Array.isArray(offer.tiers) ? offer.tiers : [];
    if (!tiers.length) return { applies: false };
    const sorted = [...tiers].sort((a, b) => Number(a.min_qty) - Number(b.min_qty));
    let matched = null;
    for (const t of sorted) {
      const minQ = Number(t.min_qty || 1);
      const maxQ = t.max_qty == null ? Infinity : Number(t.max_qty);
      if (numericQty >= minQ && numericQty <= maxQ) {
        matched = t;
        break;
      }
    }
    // If qty exceeds highest finite max_qty, pick highest tier
    if (!matched && numericQty >= Number(sorted[sorted.length - 1].min_qty || 1)) {
      matched = sorted[sorted.length - 1];
    }
    if (!matched) return { applies: false };
    return {
      applies: true,
      unitPrice: round2(matched.unit_price),
      matchedTier: matched,
    };
  }

  if (offerType === "BUNDLE_ADDON") {
    const cfg = offer.bundle_config || {};
    const triggerPid = cfg.trigger_product_id ? Number(cfg.trigger_product_id) : null;
    const minTotal = Number(cfg.min_invoice_total || 0);
    const maxQty = cfg.max_qty_per_invoice ? Number(cfg.max_qty_per_invoice) : null;

    const otherItems = (Array.isArray(invoiceItems) ? invoiceItems : []).filter(
      (it) => Number(it.product_id) !== Number(offer.product_id) && !it.is_return,
    );

    let conditionMet = false;
    if (triggerPid) {
      conditionMet = otherItems.some(
        (it) => Number(it.product_id) === triggerPid && Number(it.quantity || 0) > 0,
      );
    } else if (minTotal > 0) {
      const otherSubtotal = otherItems.reduce(
        (sum, it) => sum + Number(it.price || 0) * Number(it.quantity || 0),
        0,
      );
      conditionMet = otherSubtotal >= minTotal;
    } else {
      conditionMet = otherItems.length > 0;
    }

    if (!conditionMet) return { applies: false, bundleConditionMissing: true };
    if (maxQty && numericQty > maxQty) {
      return { applies: false, bundleMaxQtyExceeded: true, maxQty };
    }
    const promoPrice = round2(offer.promo_price);
    if (promoPrice <= 0) return { applies: false };
    return { applies: true, unitPrice: promoPrice };
  }

  // FIXED_PROMO
  const promoPrice = round2(offer.promo_price);
  if (promoPrice <= 0) return { applies: false };
  return { applies: true, unitPrice: promoPrice };
}

function computeOfferCommission(offer, qty, lineTotal) {
  if (!offer) return 0;
  const cType = String(offer.commission_type || "none");
  const cVal = Number(offer.commission_value || 0);
  if (cVal <= 0 || qty <= 0) return 0;
  if (cType === "fixed_per_unit") {
    return round2(cVal * qty);
  }
  if (cType === "percent") {
    return round2((lineTotal * cVal) / 100);
  }
  return 0;
}

async function syncProductClearanceFlag(clientOrPool, productId) {
  const res = await clientOrPool.query(
    `SELECT COUNT(*)::int AS cnt FROM product_clearance_offers WHERE product_id = $1 AND is_active = true`,
    [productId],
  );
  const hasActive = (res.rows[0]?.cnt || 0) > 0;
  await clientOrPool.query(
    `UPDATE products
     SET is_clearance = $2,
         clearance_started_at = CASE WHEN $2 THEN COALESCE(clearance_started_at, NOW()) ELSE NULL END
     WHERE id = $1`,
    [productId, hasActive],
  );
  return hasActive;
}

function buildSmartSuggestion({ branchId, cost, normalPrice, qty, daysIdle }) {
  const safeCost = round2(cost);
  const safeNormal = round2(normalPrice);
  if (safeCost <= 0) {
    return {
      offer_type: branchId === 2 ? "TIERED_QTY" : "FIXED_PROMO",
      promo_price: safeNormal > 0 ? round2(safeNormal * 0.85) : 0,
      tiers: [],
    };
  }

  if (Number(branchId) === 2) {
    // Wholesale: 3 smart tiers strictly above cost
    const t1 = Math.min(
      safeNormal > safeCost ? round2(safeNormal - Math.max(5, (safeNormal - safeCost) * 0.45)) : round2(safeCost * 1.06),
      safeNormal > safeCost ? round2(safeNormal - 1) : round2(safeCost * 1.06),
    );
    const tier1Price = Math.max(round2(safeCost * 1.05), Math.ceil(t1));
    const tier2Price = Math.max(round2(safeCost * 1.025), Math.ceil(safeCost + (tier1Price - safeCost) * 0.5));
    const tier3Price = Math.max(round2(safeCost + 1), Math.ceil(safeCost * 1.005));

    const maxT1 = qty >= 10 ? 4 : Math.max(1, Math.floor(qty * 0.25));
    const maxT2 = qty >= 25 ? 15 : Math.max(maxT1 + 1, Math.floor(qty * 0.6));

    return {
      offer_type: "TIERED_QTY",
      promo_price: tier1Price,
      tiers: [
        { min_qty: 1, max_qty: maxT1, unit_price: tier1Price },
        { min_qty: maxT1 + 1, max_qty: maxT2, unit_price: Math.min(tier2Price, tier1Price) },
        { min_qty: maxT2 + 1, max_qty: null, unit_price: Math.min(tier3Price, tier2Price) },
      ],
    };
  }

  // Retail Showroom: 3-level fixed promo based on days idle
  let markup = 1.08; // slow 60-90d
  if (daysIdle == null || daysIdle >= 180) markup = 1.04; // dead >= 6 months
  else if (daysIdle >= 90) markup = 1.06; // dead 90-180d

  let suggested = Math.ceil((safeCost * markup) / 5) * 5;
  if (safeNormal > safeCost && suggested >= safeNormal) {
    suggested = Math.max(Math.ceil(safeCost * 1.02), round2(safeNormal * 0.9));
  }
  return {
    offer_type: "FIXED_PROMO",
    promo_price: round2(suggested),
    tiers: [],
  };
}

async function getDeadStockRadar(pool, { branchId = 1, minDays = 90, search = "", manufacturer = "all", limit = 100 }) {
  await ensureClearanceOffersSchema(pool);
  const bId = Number(branchId) === 2 ? 2 : 1;
  const isWholesale = bId === 2;
  const costExpr = isWholesale
    ? "COALESCE(NULLIF(p.purchase_price, 0), p.retail_purchase_price, 0)"
    : "COALESCE(NULLIF(p.retail_purchase_price, 0), p.purchase_price, 0)";
  const priceExpr = isWholesale ? "COALESCE(p.wholesale_price, 0)" : "COALESCE(p.retail_price, 0)";
  const pkgExpr = isWholesale ? "p.wholesale_package" : "p.retail_package";

  const params = [bId];
  const filters = ["p.is_active IS NOT FALSE"];
  if (manufacturer && manufacturer !== "all") {
    params.push(manufacturer);
    filters.push(`p.manufacturer = $${params.length}`);
  }
  if (search && search.trim()) {
    const cleanSearch = search.trim();
    params.push(`%${cleanSearch}%`);
    const likeIdx = params.length;
    params.push(cleanSearch);
    const exactIdx = params.length;
    filters.push(
      `(p.name ILIKE $${likeIdx} OR COALESCE(p.barcode, '') ILIKE $${likeIdx} OR p.id::text = $${exactIdx} OR COALESCE(p.manufacturer, '') ILIKE $${likeIdx} OR EXISTS (SELECT 1 FROM product_variants pv WHERE pv.product_id = p.id AND COALESCE(pv.barcode, '') ILIKE $${likeIdx}))`,
    );
  }

  const sql = `
    WITH branch_stock AS (
      SELECT s.product_id, COALESCE(SUM(s.quantity), 0) AS qty
      FROM stock s
      WHERE s.warehouse_id = $1 AND s.quantity > 0
      GROUP BY s.product_id
    ),
    branch_sales AS (
      SELECT
        ii.product_id,
        COALESCE(SUM(CASE WHEN i.invoice_date >= CURRENT_DATE - INTERVAL '90 days'
          THEN CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END
          ELSE 0 END), 0) AS sold_90d,
        COALESCE(SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END), 0) AS sold_all,
        MAX(i.invoice_date) AS last_sale_date
      FROM invoice_items ii
      JOIN invoices i ON i.id = ii.invoice_id
      WHERE i.branch_id = $1
        AND i.movement_type = 'sale'
        AND i.is_void IS NOT TRUE
      GROUP BY ii.product_id
    )
    SELECT
      p.id AS product_id,
      p.name,
      p.barcode,
      p.manufacturer,
      ${pkgExpr} AS package,
      ${costExpr} AS unit_cost,
      ${priceExpr} AS normal_price,
      bs.qty::numeric AS stock_qty,
      ROUND((bs.qty * ${costExpr})::numeric, 2) AS trapped_capital,
      COALESCE(sl.sold_90d, 0)::numeric AS sold_90d,
      COALESCE(sl.sold_all, 0)::numeric AS sold_all,
      to_char(sl.last_sale_date, 'YYYY-MM-DD') AS last_sale_date,
      CASE
        WHEN sl.last_sale_date IS NULL THEN NULL
        ELSE (CURRENT_DATE - sl.last_sale_date)::int
      END AS days_idle,
      co.id AS active_offer_id,
      co.offer_type AS active_offer_type,
      co.promo_price AS active_promo_price,
      co.tiers AS active_tiers
    FROM branch_stock bs
    JOIN products p ON p.id = bs.product_id
    LEFT JOIN branch_sales sl ON sl.product_id = bs.product_id
    LEFT JOIN product_clearance_offers co
      ON co.product_id = p.id AND co.branch_id = $1 AND co.is_active = true
    WHERE ${filters.join(" AND ")}
    ORDER BY trapped_capital DESC, bs.qty DESC
  `;

  const result = await pool.query(sql, params);
  const minDaysNum = Number(minDays);

  let totalBranchCapital = 0;
  let totalTrappedCapital = 0;
  let activeOffersCount = 0;
  const matched = [];

  for (const r of result.rows) {
    const cap = round2(r.trapped_capital);
    const qty = Number(r.stock_qty || 0);
    const sold90 = Number(r.sold_90d || 0);
    const soldAll = Number(r.sold_all || 0);
    const daysIdle = r.days_idle === null ? null : Number(r.days_idle);
    totalBranchCapital += cap;
    if (r.active_offer_id) activeOffersCount++;

    let isMatch = false;
    if (minDays === "never") {
      isMatch = soldAll <= 0;
    } else if (minDays === "all") {
      isMatch = true;
    } else if (minDays === "slow") {
      const monthlyRate = sold90 / 3;
      isMatch = sold90 <= 0 || (monthlyRate > 0 && qty / monthlyRate >= 6);
    } else {
      const cutoff = Number.isFinite(minDaysNum) && minDaysNum > 0 ? minDaysNum : 90;
      isMatch = daysIdle === null || daysIdle >= cutoff;
    }

    if (isMatch) {
      totalTrappedCapital += cap;
      const suggestion = buildSmartSuggestion({
        branchId: bId,
        cost: r.unit_cost,
        normalPrice: r.normal_price,
        qty,
        daysIdle,
      });
      matched.push({
        product_id: Number(r.product_id),
        name: r.name,
        barcode: r.barcode || "",
        manufacturer: r.manufacturer || "غير محدد",
        package: r.package || "",
        unit_cost: round2(r.unit_cost),
        normal_price: round2(r.normal_price),
        stock_qty: qty,
        trapped_capital: cap,
        sold_90d: sold90,
        sold_all: soldAll,
        last_sale_date: r.last_sale_date,
        days_idle: daysIdle,
        active_offer_id: r.active_offer_id ? Number(r.active_offer_id) : null,
        active_offer_type: r.active_offer_type || null,
        active_promo_price: r.active_promo_price != null ? round2(r.active_promo_price) : null,
        active_tiers: r.active_tiers || [],
        suggestion,
      });
    }
  }

  return {
    branch_id: bId,
    summary: {
      total_branch_capital: round2(totalBranchCapital),
      trapped_capital: round2(totalTrappedCapital),
      trapped_skus_count: matched.length,
      active_offers_count: activeOffersCount,
      trapped_share_pct: totalBranchCapital > 0 ? round2((totalTrappedCapital / totalBranchCapital) * 100) : 0,
    },
    items: matched.slice(0, Math.min(300, Math.max(10, Number(limit) || 100))),
  };
}

async function listClearanceOffers(pool, { branchId, activeOnly = false }) {
  await ensureClearanceOffersSchema(pool);
  const params = [];
  const conds = [];
  if (branchId && Number(branchId) > 0) {
    params.push(Number(branchId));
    conds.push(`co.branch_id = $${params.length}`);
  }
  if (activeOnly) {
    conds.push(`co.is_active = true`);
  }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const res = await pool.query(
    `
    SELECT
      co.*,
      p.name AS product_name,
      p.manufacturer,
      p.barcode,
      CASE WHEN co.branch_id = 2 THEN p.wholesale_package ELSE p.retail_package END AS package,
      CASE WHEN co.branch_id = 2 THEN COALESCE(p.wholesale_price, 0) ELSE COALESCE(p.retail_price, 0) END AS current_normal_price,
      CASE WHEN co.branch_id = 2 THEN COALESCE(NULLIF(p.purchase_price, 0), p.retail_purchase_price, 0)
           ELSE COALESCE(NULLIF(p.retail_purchase_price, 0), p.purchase_price, 0) END AS current_cost,
      tp.name AS trigger_product_name,
      tp.barcode AS trigger_product_barcode,
      CASE WHEN co.branch_id = 2 THEN COALESCE(tp.wholesale_price, 0) ELSE COALESCE(tp.retail_price, 0) END AS trigger_product_price,
      COALESCE((
        SELECT SUM(s.quantity) FROM stock s
        WHERE s.product_id = co.product_id AND s.warehouse_id = co.branch_id
      ), 0)::numeric AS remaining_stock,
      COALESCE((
        SELECT SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END)
        FROM invoice_items ii
        JOIN invoices i ON i.id = ii.invoice_id
        WHERE ii.clearance_offer_id = co.id AND i.is_void IS NOT TRUE
      ), 0)::numeric AS sold_units,
      COALESCE((
        SELECT SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.total ELSE ii.total END)
        FROM invoice_items ii
        JOIN invoices i ON i.id = ii.invoice_id
        WHERE ii.clearance_offer_id = co.id AND i.is_void IS NOT TRUE
      ), 0)::numeric AS cash_liquidated,
      COALESCE((
        SELECT SUM(COALESCE(ii.clearance_commission, 0))
        FROM invoice_items ii
        JOIN invoices i ON i.id = ii.invoice_id
        WHERE ii.clearance_offer_id = co.id AND i.is_void IS NOT TRUE
      ), 0)::numeric AS total_commission
    FROM product_clearance_offers co
    JOIN products p ON p.id = co.product_id
    LEFT JOIN products tp
      ON tp.id = NULLIF((co.bundle_config->>'trigger_product_id'), '')::int
    ${where}
    ORDER BY co.is_active DESC, co.updated_at DESC, co.id DESC
    `,
    params,
  );

  return res.rows.map((r) => {
    const initialQty = Math.max(Number(r.initial_stock_qty || 0), Number(r.remaining_stock || 0) + Number(r.sold_units || 0));
    const soldUnits = Number(r.sold_units || 0);
    const remainingStock = Number(r.remaining_stock || 0);
    const cashLiquidated = round2(r.cash_liquidated);
    const costSnap = round2(r.cost_snapshot || r.current_cost);
    const estProfit = round2(cashLiquidated - soldUnits * costSnap);
    return {
      ...r,
      id: Number(r.id),
      product_id: Number(r.product_id),
      branch_id: Number(r.branch_id),
      bundle_config: r.bundle_config
        ? {
            ...r.bundle_config,
            trigger_product_name: r.trigger_product_name || null,
            trigger_product_barcode: r.trigger_product_barcode || null,
            trigger_product_price: round2(r.trigger_product_price || 0),
          }
        : null,
      promo_price: r.promo_price != null ? round2(r.promo_price) : null,
      original_price_snapshot: round2(r.original_price_snapshot || r.current_normal_price),
      cost_snapshot: costSnap,
      floor_price: r.floor_price != null ? round2(r.floor_price) : costSnap,
      commission_value: round2(r.commission_value),
      initial_stock_qty: initialQty,
      remaining_stock: remainingStock,
      sold_units: soldUnits,
      cash_liquidated: cashLiquidated,
      estimated_profit: estProfit,
      total_commission: round2(r.total_commission),
      progress_pct: initialQty > 0 ? Math.min(100, Math.round((soldUnits / initialQty) * 100)) : 0,
    };
  });
}

async function getActiveOffersMap(pool, branchId) {
  await ensureClearanceOffersSchema(pool);
  const bId = Number(branchId) === 2 ? 2 : 1;
  const cached = activeMapCache.get(bId);
  if (cached && Date.now() - cached.ts < ACTIVE_MAP_TTL_MS) {
    return cached.data;
  }

  const res = await pool.query(
    `
    SELECT
      co.id, co.product_id, co.branch_id, co.offer_type, co.promo_price, co.tiers,
      co.bundle_config, co.original_price_snapshot, co.cost_snapshot, co.floor_price,
      co.cash_only, co.no_extra_discount, co.no_return, co.auto_disable_on_zero_stock,
      co.commission_type, co.commission_value, co.starts_at, co.ends_at, co.is_active, co.notes,
      p.name AS product_name,
      p.barcode AS product_barcode,
      p.manufacturer AS product_manufacturer,
      CASE WHEN co.branch_id = 2 THEN p.wholesale_package ELSE p.retail_package END AS product_package,
      tp.name AS trigger_product_name,
      tp.barcode AS trigger_product_barcode,
      CASE WHEN co.branch_id = 2 THEN COALESCE(tp.wholesale_price, 0) ELSE COALESCE(tp.retail_price, 0) END AS trigger_product_price
    FROM product_clearance_offers co
    JOIN products p ON p.id = co.product_id
    LEFT JOIN products tp
      ON tp.id = NULLIF((co.bundle_config->>'trigger_product_id'), '')::int
    WHERE co.branch_id = $1
      AND co.is_active = true
      AND (co.ends_at IS NULL OR co.ends_at >= NOW())
    `,
    [bId],
  );

  const map = {};
  for (const r of res.rows) {
    map[String(r.product_id)] = {
      id: Number(r.id),
      product_id: Number(r.product_id),
      branch_id: Number(r.branch_id),
      product_name: r.product_name || null,
      product_barcode: r.product_barcode || null,
      product_manufacturer: r.product_manufacturer || null,
      product_package: r.product_package || null,
      offer_type: r.offer_type,
      promo_price: r.promo_price != null ? round2(r.promo_price) : null,
      tiers: Array.isArray(r.tiers) ? r.tiers : [],
      bundle_config: r.bundle_config
        ? {
            ...r.bundle_config,
            trigger_product_name: r.trigger_product_name || null,
            trigger_product_barcode: r.trigger_product_barcode || null,
            trigger_product_price: round2(r.trigger_product_price || 0),
          }
        : null,
      original_price_snapshot: round2(r.original_price_snapshot),
      cost_snapshot: round2(r.cost_snapshot),
      floor_price: round2(r.floor_price),
      cash_only: Boolean(r.cash_only),
      no_extra_discount: Boolean(r.no_extra_discount),
      no_return: Boolean(r.no_return),
      auto_disable_on_zero_stock: Boolean(r.auto_disable_on_zero_stock),
      commission_type: r.commission_type || "none",
      commission_value: round2(r.commission_value),
      starts_at: r.starts_at,
      ends_at: r.ends_at,
      is_active: Boolean(r.is_active),
      notes: r.notes || null,
    };
  }

  activeMapCache.set(bId, { ts: Date.now(), data: map });
  return map;
}

async function createOrReplaceOffer(pool, payload, user, io) {
  await ensureClearanceOffersSchema(pool);
  const productId = Number(payload.product_id);
  const branchId = Number(payload.branch_id);
  if (!Number.isInteger(productId) || productId <= 0) {
    throw Object.assign(new Error("معرف الصنف غير صحيح"), { statusCode: 400 });
  }
  if (branchId !== 1 && branchId !== 2) {
    throw Object.assign(new Error("الفرع يجب أن يكون 1 (المعرض) أو 2 (المخزن الرئيسي)"), { statusCode: 400 });
  }

  const offerType = String(payload.offer_type || (branchId === 2 ? "TIERED_QTY" : "FIXED_PROMO")).toUpperCase();
  if (!["FIXED_PROMO", "TIERED_QTY", "BUNDLE_ADDON"].includes(offerType)) {
    throw Object.assign(new Error("نوع العرض غير صحيح"), { statusCode: 400 });
  }

  const prodRes = await pool.query(
    `SELECT id, name, purchase_price, retail_purchase_price, wholesale_price, retail_price FROM products WHERE id = $1`,
    [productId],
  );
  if (!prodRes.rows.length) {
    throw Object.assign(new Error("الصنف غير موجود"), { statusCode: 404 });
  }
  const prod = prodRes.rows[0];
  const unitCost = round2(
    branchId === 2
      ? Number(prod.purchase_price) || Number(prod.retail_purchase_price) || 0
      : Number(prod.retail_purchase_price) || Number(prod.purchase_price) || 0,
  );
  const normalPrice = round2(branchId === 2 ? prod.wholesale_price : prod.retail_price);

  let promoPrice = payload.promo_price != null && payload.promo_price !== "" ? round2(payload.promo_price) : null;
  let tiers = [];
  let minOfferPrice = promoPrice;

  if (offerType === "TIERED_QTY") {
    tiers = normalizeTiers(payload.tiers);
    if (!tiers.length) {
      throw Object.assign(new Error("يجب إدخال شريحة كمية واحدة على الأقل"), { statusCode: 400 });
    }
    minOfferPrice = Math.min(...tiers.map((t) => t.unit_price));
    promoPrice = tiers[0].unit_price;
  } else {
    if (!promoPrice || promoPrice <= 0) {
      throw Object.assign(new Error("سعر العرض يجب أن يكون أكبر من صفر"), { statusCode: 400 });
    }
    minOfferPrice = promoPrice;
  }

  if (unitCost > 0 && minOfferPrice < unitCost && !payload.allow_below_cost) {
    throw Object.assign(
      new Error(
        `تنبيه مالي: أقل سعر عرض (${minOfferPrice} ج.م) أقل من التكلفة (${unitCost} ج.م). فعّل خيار السماح بالبيع تحت التكلفة للتأكيد.`,
      ),
      { statusCode: 400, code: "BELOW_COST_CONFIRM_REQUIRED", unit_cost: unitCost, min_offer_price: minOfferPrice },
    );
  }

  const stkRes = await pool.query(
    `SELECT COALESCE(SUM(quantity), 0)::int AS qty FROM stock WHERE product_id = $1 AND warehouse_id = $2`,
    [productId, branchId],
  );
  const initialQty = Math.max(0, Number(stkRes.rows[0]?.qty || 0));

  const commissionType = ["none", "fixed_per_unit", "percent"].includes(payload.commission_type)
    ? payload.commission_type
    : "none";
  const commissionValue = commissionType === "none" ? 0 : Math.max(0, round2(payload.commission_value));

  const bundleConfig =
    offerType === "BUNDLE_ADDON"
      ? {
          trigger_product_id: payload.bundle_config?.trigger_product_id
            ? Number(payload.bundle_config.trigger_product_id)
            : null,
          min_invoice_total: Number(payload.bundle_config?.min_invoice_total || 0) || null,
          max_qty_per_invoice: payload.bundle_config?.max_qty_per_invoice
            ? Number(payload.bundle_config.max_qty_per_invoice)
            : null,
        }
      : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Deactivate any previous active offer for this (product_id, branch_id)
    await client.query(
      `UPDATE product_clearance_offers SET is_active = false, updated_at = NOW() WHERE product_id = $1 AND branch_id = $2 AND is_active = true`,
      [productId, branchId],
    );

    const ins = await client.query(
      `
      INSERT INTO product_clearance_offers (
        product_id, branch_id, offer_type, promo_price, tiers, bundle_config,
        original_price_snapshot, cost_snapshot, floor_price,
        cash_only, no_extra_discount, no_return, auto_disable_on_zero_stock,
        commission_type, commission_value, initial_stock_qty,
        ends_at, is_active, notes, created_by, created_by_name
      )
      VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,true,$18,$19,$20)
      RETURNING *
      `,
      [
        productId,
        branchId,
        offerType,
        promoPrice,
        JSON.stringify(tiers),
        bundleConfig ? JSON.stringify(bundleConfig) : null,
        normalPrice,
        unitCost,
        minOfferPrice,
        payload.cash_only !== false,
        payload.no_extra_discount !== false,
        payload.no_return !== false,
        payload.auto_disable_on_zero_stock !== false,
        commissionType,
        commissionValue,
        initialQty,
        payload.ends_at || null,
        payload.notes || null,
        user?.id || null,
        user?.username || null,
      ],
    );

    await syncProductClearanceFlag(client, productId);
    await client.query("COMMIT");

    invalidateClearanceCache(branchId);
    if (io) {
      io.emit("data:clearance", { action: "created", branch_id: branchId, product_id: productId });
      io.emit("data:products", { action: "clearance_updated", product_id: productId });
    }
    return ins.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function toggleClearanceOffer(pool, offerId, nextActive, io) {
  await ensureClearanceOffersSchema(pool);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query(`SELECT * FROM product_clearance_offers WHERE id = $1`, [offerId]);
    if (!existing.rows.length) {
      throw Object.assign(new Error("عرض التصفية غير موجود"), { statusCode: 404 });
    }
    const row = existing.rows[0];
    if (nextActive) {
      // Ensure only 1 active offer per (product_id, branch_id)
      await client.query(
        `UPDATE product_clearance_offers SET is_active = false, updated_at = NOW()
         WHERE product_id = $1 AND branch_id = $2 AND is_active = true AND id <> $3`,
        [row.product_id, row.branch_id, offerId],
      );
    }
    const upd = await client.query(
      `UPDATE product_clearance_offers SET is_active = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [offerId, Boolean(nextActive)],
    );
    await syncProductClearanceFlag(client, row.product_id);
    await client.query("COMMIT");

    invalidateClearanceCache(row.branch_id);
    if (io) {
      io.emit("data:clearance", { action: "toggled", branch_id: row.branch_id, product_id: row.product_id });
      io.emit("data:products", { action: "clearance_updated", product_id: row.product_id });
    }
    return upd.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getClearanceLiquidationReport(pool, { branchId, from, to }) {
  await ensureClearanceOffersSchema(pool);
  const params = [];
  const conds = [
    "i.movement_type = 'sale'",
    "i.is_void IS NOT TRUE",
    "(COALESCE(ii.is_clearance, false) = true OR ii.clearance_offer_id IS NOT NULL)",
  ];
  if (branchId && Number(branchId) > 0) {
    params.push(Number(branchId));
    conds.push(`i.branch_id = $${params.length}`);
  }
  if (from) {
    params.push(from);
    conds.push(`i.invoice_date >= $${params.length}::date`);
  }
  if (to) {
    params.push(to);
    conds.push(`i.invoice_date <= $${params.length}::date`);
  }

  const where = `WHERE ${conds.join(" AND ")}`;
  const [summaryRes, staffRes, prodRes] = await Promise.all([
    pool.query(
      `
      SELECT
        COUNT(DISTINCT i.id)::int AS invoices_count,
        COALESCE(SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END), 0)::numeric AS total_units,
        COALESCE(SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.total ELSE ii.total END), 0)::numeric AS cash_liquidated,
        COALESCE(SUM(
          (CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END) * COALESCE(ii.cost_price, 0)
        ), 0)::numeric AS total_cost,
        COALESCE(SUM(COALESCE(ii.clearance_commission, 0)), 0)::numeric AS total_commission
      FROM invoice_items ii
      JOIN invoices i ON i.id = ii.invoice_id
      ${where}
      `,
      params,
    ),
    pool.query(
      `
      SELECT
        COALESCE(NULLIF(BTRIM(i.created_by_name), ''), 'غير محدد') AS staff_name,
        COUNT(DISTINCT i.id)::int AS invoices_count,
        COALESCE(SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END), 0)::numeric AS units_cleared,
        COALESCE(SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.total ELSE ii.total END), 0)::numeric AS cash_liquidated,
        COALESCE(SUM(COALESCE(ii.clearance_commission, 0)), 0)::numeric AS total_commission
      FROM invoice_items ii
      JOIN invoices i ON i.id = ii.invoice_id
      ${where}
      GROUP BY 1
      ORDER BY cash_liquidated DESC
      `,
      params,
    ),
    pool.query(
      `
      SELECT
        ii.product_id,
        MAX(ii.product_name) AS product_name,
        MAX(p.barcode) AS barcode,
        MAX(p.manufacturer) AS manufacturer,
        COUNT(DISTINCT i.id)::int AS invoices_count,
        COALESCE(SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END), 0)::numeric AS units_cleared,
        COALESCE(SUM(CASE WHEN COALESCE(ii.is_return, false) THEN -ii.total ELSE ii.total END), 0)::numeric AS cash_liquidated,
        COALESCE(SUM(
          (CASE WHEN COALESCE(ii.is_return, false) THEN -ii.quantity ELSE ii.quantity END) * COALESCE(ii.cost_price, 0)
        ), 0)::numeric AS total_cost,
        COALESCE(SUM(COALESCE(ii.clearance_commission, 0)), 0)::numeric AS total_commission
      FROM invoice_items ii
      JOIN invoices i ON i.id = ii.invoice_id
      LEFT JOIN products p ON p.id = ii.product_id
      ${where}
      GROUP BY ii.product_id
      ORDER BY cash_liquidated DESC
      LIMIT 50
      `,
      params,
    ),
  ]);

  const s = summaryRes.rows[0] || {};
  const cash = round2(s.cash_liquidated);
  const cost = round2(s.total_cost);
  return {
    summary: {
      invoices_count: Number(s.invoices_count || 0),
      total_units: Number(s.total_units || 0),
      cash_liquidated: cash,
      total_cost: cost,
      net_profit: round2(cash - cost),
      total_commission: round2(s.total_commission),
    },
    by_staff: staffRes.rows.map((r) => ({
      staff_name: r.staff_name,
      invoices_count: Number(r.invoices_count || 0),
      units_cleared: Number(r.units_cleared || 0),
      cash_liquidated: round2(r.cash_liquidated),
      total_commission: round2(r.total_commission),
    })),
    by_product: prodRes.rows.map((r) => {
      const pCash = round2(r.cash_liquidated);
      const pCost = round2(r.total_cost);
      return {
        product_id: Number(r.product_id),
        product_name: r.product_name,
        barcode: r.barcode || "",
        manufacturer: r.manufacturer || "غير محدد",
        invoices_count: Number(r.invoices_count || 0),
        units_cleared: Number(r.units_cleared || 0),
        cash_liquidated: pCash,
        net_profit: round2(pCash - pCost),
        total_commission: round2(r.total_commission),
      };
    }),
  };
}

/**
 * Validates and enriches normalized invoice items on sale create/update.
 * Enforces non-admin guardrails (no_return, floor price, no_extra_discount, cash_only)
 * and computes per-line clearance metadata & commission.
 */
async function validateAndEnrichClearanceItems(
  client,
  {
    branchId,
    movementType,
    items,
    paidAmount,
    finalTotal,
    isAdmin = false,
    isEdit = false,
    existingInvoiceItems = [],
  },
) {
  if (movementType !== "sale" || !Array.isArray(items) || !items.length) {
    return { items, matchedOfferProductIds: [] };
  }
  await ensureClearanceOffersSchema(client);

  // On edit, preserve previously saved clearance metadata on untouched historical lines
  // (and on lines whose original offer may have since been deactivated).
  const preservedIndexes = new Set();
  if (isEdit) {
    const existingPools = new Map();
    for (const row of existingInvoiceItems || []) {
      const key = `${Number(row.product_id || 0)}:${Number(row.variant_id || 0)}:${Boolean(row.is_return)}`;
      if (!existingPools.has(key)) existingPools.set(key, []);
      existingPools.get(key).push(row);
    }

    items.forEach((it, idx) => {
      const key = `${Number(it.product_id || 0)}:${Number(it.variant_id || 0)}:${Boolean(it.itemIsReturn || it.is_return)}`;
      const pool = existingPools.get(key);
      const saved = pool && pool.length > 0 ? pool.shift() : null;

      if (saved && saved.clearance_offer_id != null) {
        it.isClearance = true;
        it.clearance_offer_id = Number(saved.clearance_offer_id);
        it.clearance_original_price =
          saved.clearance_original_price != null ? round2(saved.clearance_original_price) : null;
        it.clearance_commission = round2(saved.clearance_commission || 0);
        it.clearance_no_return = Boolean(saved.clearance_no_return);
      }

      if (it._preserve_saved_price === true) {
        preservedIndexes.add(idx);
      }
    });
  }

  const bId = Number(branchId) === 2 ? 2 : 1;
  const productIds = [
    ...new Set(items.map((it) => Number(it.product_id)).filter((n) => Number.isInteger(n) && n > 0)),
  ];
  if (!productIds.length) return { items, matchedOfferProductIds: [] };

  const offerRes = await client.query(
    `
    SELECT * FROM product_clearance_offers
    WHERE branch_id = $1
      AND product_id = ANY($2::int[])
      AND is_active = true
      AND (ends_at IS NULL OR ends_at >= NOW())
    `,
    [bId, productIds],
  );

  if (!offerRes.rows.length) {
    return { items, matchedOfferProductIds: [] };
  }

  const offerByPid = new Map();
  for (const row of offerRes.rows) {
    offerByPid.set(Number(row.product_id), row);
  }

  // Aggregate non-return qty per product across lines for tiered pricing
  const totalQtyByPid = new Map();
  for (const it of items) {
    if (it.itemIsReturn || it.is_return) continue;
    const pid = Number(it.product_id);
    totalQtyByPid.set(pid, (totalQtyByPid.get(pid) || 0) + Number(it.quantity || 0));
  }

  let hasCashOnlyClearance = false;
  const matchedOfferProductIds = new Set();

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    if (preservedIndexes.has(idx)) continue;

    const pid = Number(it.product_id);
    const offer = offerByPid.get(pid);
    if (!offer) continue;

    const isRet = Boolean(it.itemIsReturn || it.is_return);
    const qty = Number(it.quantity || 0);
    const aggQty = totalQtyByPid.get(pid) || qty;

    if (isRet) {
      if (offer.no_return && !isAdmin) {
        throw Object.assign(
          new Error(`الصنف "${it.product_name || pid}" عليه عرض تصفية (لا يُرد ولا يُستبدل) — يتطلب موافقة الإدارة`),
          { statusCode: 403, code: "CLEARANCE_NO_RETURN" },
        );
      }
      it.isClearance = true;
      it.clearance_offer_id = Number(offer.id);
      it.clearance_original_price = round2(offer.original_price_snapshot);
      it.clearance_no_return = Boolean(offer.no_return);
      it.clearance_commission = 0;
      continue;
    }

    const resolved = resolveOfferPrice(offer, aggQty, items);
    if (!resolved.applies) continue;

    matchedOfferProductIds.add(pid);

    const linePrice = round2(it.price);
    const lineDiscount = round2(it.discount || 0);

    if (!isAdmin && linePrice < resolved.unitPrice - 0.01) {
      throw Object.assign(
        new Error(
          `ممنوع بيع صنف التصفية "${it.product_name || pid}" بأقل من سعر الشريحة المحدد (${resolved.unitPrice} ج.م)`,
        ),
        { statusCode: 403, code: "CLEARANCE_BELOW_TIER_PRICE" },
      );
    }

    if (!isAdmin && offer.no_extra_discount && lineDiscount > 0.01) {
      throw Object.assign(
        new Error(`ممنوع إضافة خصم إضافي على صنف التصفية "${it.product_name || pid}"`),
        { statusCode: 403, code: "CLEARANCE_NO_EXTRA_DISCOUNT" },
      );
    }

    if (offer.cash_only) {
      hasCashOnlyClearance = true;
    }

    const lineTotal = round2(it.total ?? it.itemTotal ?? linePrice * qty - lineDiscount * qty);
    it.isClearance = true;
    it.clearance_offer_id = Number(offer.id);
    it.clearance_original_price = round2(offer.original_price_snapshot);
    it.clearance_no_return = Boolean(offer.no_return);
    it.clearance_commission = computeOfferCommission(offer, qty, lineTotal);
  }

  if (hasCashOnlyClearance && !isAdmin && Number(paidAmount || 0) + 0.01 < Number(finalTotal || 0)) {
    throw Object.assign(
      new Error("الفاتورة تحتوي على أصناف تصفية — البيع كاش فوري فقط (ممنوع البيع الآجل بدون موافقة الإدارة)"),
      { statusCode: 403, code: "CLEARANCE_CASH_ONLY" },
    );
  }

  return { items, matchedOfferProductIds: [...matchedOfferProductIds] };
}

/**
 * Auto-disables active clearance offers with auto_disable_on_zero_stock = true
 * whenever remaining branch stock reaches <= 0 after a sale.
 */
async function autoDisableDepletedClearanceOffers(client, branchId, productIds, io) {
  if (!Array.isArray(productIds) || !productIds.length) return [];
  const bId = Number(branchId) === 2 ? 2 : 1;
  const depleted = await client.query(
    `
    SELECT co.id, co.product_id
    FROM product_clearance_offers co
    WHERE co.branch_id = $1
      AND co.product_id = ANY($2::int[])
      AND co.is_active = true
      AND co.auto_disable_on_zero_stock = true
      AND COALESCE((
        SELECT SUM(s.quantity) FROM stock s
        WHERE s.product_id = co.product_id AND s.warehouse_id = co.branch_id
      ), 0) <= 0
    `,
    [bId, productIds],
  );

  if (!depleted.rows.length) return [];

  const disabledIds = [];
  for (const row of depleted.rows) {
    await client.query(
      `UPDATE product_clearance_offers SET is_active = false, updated_at = NOW(), notes = COALESCE(notes || ' | ', '') || 'تم الإيقاف تلقائياً عند نفاد المخزون' WHERE id = $1`,
      [row.id],
    );
    await syncProductClearanceFlag(client, row.product_id);
    disabledIds.push(Number(row.id));
  }

  invalidateClearanceCache(bId);
  if (io) {
    io.emit("data:clearance", { action: "auto_disabled_zero_stock", branch_id: bId, offer_ids: disabledIds });
    io.emit("data:products", { action: "clearance_updated" });
  }
  return disabledIds;
}

module.exports = {
  ensureClearanceOffersSchema,
  invalidateClearanceCache,
  resolveOfferPrice,
  computeOfferCommission,
  getDeadStockRadar,
  listClearanceOffers,
  getActiveOffersMap,
  createOrReplaceOffer,
  toggleClearanceOffer,
  getClearanceLiquidationReport,
  validateAndEnrichClearanceItems,
  autoDisableDepletedClearanceOffers,
};
