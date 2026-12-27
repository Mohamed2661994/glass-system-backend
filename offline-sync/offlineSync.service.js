/**
 * QuazCode CoWork — Offline Sync Staging, Verification Engine, TOCTOU Commit & Delta Service (Phase 1)
 * Implements V3.2 Locked Final Spec:
 *  - Auto-Push to Staging (offline_sync_sessions + offline_sync_requests)
 *  - Verification Engine (Idempotency, Stock Check, Aggregate Revision OCC, Child Payment Guard, Dependency Chain Isolation)
 *  - Tiered Approval & Configurable auto_commit_verified_creates (Soft Launch = false)
 *  - TOCTOU SELECT ... FOR UPDATE Commit Replay with Topological tempIdMap
 *  - under_sync_review Lock on Disputed Live Invoices (Zero Offline Trap)
 *  - Cash Variance Alerts on Rejection of Cash-Impacting Requests
 *  - Branch-Scoped Delta/Bootstrap Pull with sync_deletions Tombstones & schema_version Gate
 */

const CURRENT_SCHEMA_VERSION = 1;

const ACTION_PRIORITY = {
  CREATE_CUSTOMER: 10,
  CREATE_INVOICE: 20,
  UPDATE_INVOICE: 30,
  DELETE_INVOICE: 40,
  CREATE_CASH_IN: 50,
  CREATE_CASH_OUT: 60,
  CREATE_TRANSFER_REQUEST: 70,
};

function isUuid(val) {
  return (
    typeof val === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val.trim())
  );
}

function getWarehouseIdForInvoice(invoiceType, branchId) {
  if (invoiceType === "retail") return 1;
  if (invoiceType === "wholesale") return 2;
  return Number(branchId) === 1 ? 1 : 2;
}

function getMovementTypeForInvoice(movementType, isReturn) {
  if (movementType === "purchase") return isReturn ? "return_purchase" : "purchase";
  return isReturn ? "return_sale" : "sale";
}

function getStockDeltaSign(movType) {
  if (["purchase", "transfer_in", "replace_in", "return_sale", "inter_branch_in", "in", "adjustment_in"].includes(movType)) {
    return 1;
  }
  if (["sale", "transfer_out", "replace_out", "return_purchase", "inter_branch_out", "out", "adjustment_out"].includes(movType)) {
    return -1;
  }
  return 0;
}

async function getOfflineSyncSettings(pool) {
  const res = await pool.query(
    `SELECT key, value, updated_at FROM app_settings WHERE key IN ('auto_commit_verified_creates', 'offline_sync_schema_version')`,
  );
  const map = {};
  for (const r of res.rows) map[r.key] = r.value;
  return {
    auto_commit_verified_creates: map.auto_commit_verified_creates === "true",
    schema_version: Number(map.offline_sync_schema_version || CURRENT_SCHEMA_VERSION),
  };
}

async function updateOfflineSyncSettings(pool, { auto_commit_verified_creates }) {
  if (typeof auto_commit_verified_creates !== "boolean") {
    throw Object.assign(new Error("auto_commit_verified_creates must be boolean"), { statusCode: 400 });
  }
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ('auto_commit_verified_creates', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [auto_commit_verified_creates ? "true" : "false"],
  );
  return getOfflineSyncSettings(pool);
}

/**
 * Computes Dependency Chains across staged requests in a session.
 * Requests sharing temp IDs, target live invoice IDs, or customer links are placed in the same chain.
 */
function assignDependencyChains(requests) {
  const parent = new Map();
  const find = (k) => {
    if (!parent.has(k)) parent.set(k, k);
    if (parent.get(k) !== k) parent.set(k, find(parent.get(k)));
    return parent.get(k);
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const r of requests) {
    const reqKey = `req:${r.client_uuid}`;
    find(reqKey);
    const p = r.payload || {};

    if (r.local_temp_id) {
      union(reqKey, `temp:${r.entity_type}:${r.local_temp_id}`);
    }
    if (r.target_live_id) {
      union(reqKey, `live:${r.entity_type}:${r.target_live_id}`);
    }
    if (p.customer_id && Number(p.customer_id) >= 900000000) {
      union(reqKey, `temp:customer:${p.customer_id}`);
    } else if (p.customer_id) {
      union(reqKey, `live:customer:${p.customer_id}`);
    }
    if (p.invoice_id && Number(p.invoice_id) >= 900000000) {
      union(reqKey, `temp:invoice:${p.invoice_id}`);
    } else if (p.invoice_id) {
      union(reqKey, `live:invoice:${p.invoice_id}`);
    }
    if (Array.isArray(r.depends_on_uuids)) {
      for (const dep of r.depends_on_uuids) {
        union(reqKey, `req:${dep}`);
      }
    }
  }

  for (const r of requests) {
    r._computed_group = find(`req:${r.client_uuid}`);
  }
  return requests;
}

async function checkDuplicateByClientUuid(client, entityType, clientUuid) {
  const tableMap = {
    invoice: "invoices",
    cash_in: "cash_in",
    cash_out: "cash_out",
    customer: "customers",
  };
  const tbl = tableMap[entityType];
  if (!tbl) return null;
  const res = await client.query(`SELECT id FROM ${tbl} WHERE client_uuid = $1 LIMIT 1`, [clientUuid]);
  return res.rows[0]?.id || null;
}

/**
 * Re-verifies all pending/non-terminal requests in a session against current Live state.
 * Also applies under_sync_review = TRUE on any disputed pre-offline live invoice.
 */
async function verifySession(pool, sessionId, { lockDisputedInvoices = true } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const sessRes = await client.query(`SELECT * FROM offline_sync_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    if (!sessRes.rows.length) {
      throw Object.assign(new Error("جلسة المزامنة غير موجودة"), { statusCode: 404 });
    }
    const session = sessRes.rows[0];

    const reqRes = await client.query(
      `SELECT * FROM offline_sync_requests WHERE session_id = $1 ORDER BY seq ASC, id ASC FOR UPDATE`,
      [sessionId],
    );
    const allRequests = assignDependencyChains(reqRes.rows);

    // Track simulated stock deltas across CREATE_INVOICE requests in this session
    const projectedStockCache = new Map();
    const getProjectedStock = async (warehouseId, productId, variantId = 0) => {
      const key = `${warehouseId}:${productId}:${variantId || 0}`;
      if (projectedStockCache.has(key)) return projectedStockCache.get(key);
      const q = await client.query(
        `SELECT COALESCE(s.quantity, 0) AS qty, p.name AS product_name
         FROM products p
         LEFT JOIN stock s ON s.product_id = p.id AND s.warehouse_id = $1 AND COALESCE(s.variant_id, 0) = $3
         WHERE p.id = $2`,
        [warehouseId, productId, variantId || 0],
      );
      const val = {
        qty: Number(q.rows[0]?.qty || 0),
        product_name: q.rows[0]?.product_name || `#${productId}`,
      };
      projectedStockCache.set(key, val);
      return val;
    };

    // Track blocked dependency groups (first seq that needs review blocks all subsequent requests in same chain)
    const blockedGroupMinSeq = new Map();
    const disputedLiveInvoiceIds = new Set();

    for (const r of allRequests) {
      if (["COMMITTED", "REJECTED", "DUPLICATE_SKIPPED"].includes(r.verification_status)) {
        continue;
      }

      const notes = [];
      let status = "VERIFIED";
      let liveAssignedId = r.live_assigned_id || null;
      const p = r.payload || {};

      // 1. Idempotency / duplicate check against Live tables
      const existingLiveId = await checkDuplicateByClientUuid(client, r.entity_type, r.client_uuid);
      if (existingLiveId && r.action_type.startsWith("CREATE_")) {
        status = "DUPLICATE_SKIPPED";
        liveAssignedId = existingLiveId;
        notes.push({
          level: "INFO",
          code: "DUPLICATE_CLIENT_UUID",
          message: `تم رصد العملية مسبقاً على السيرفر اللايف برقم #${existingLiveId} (تم منع التكرار تلقائياً)`,
        });
      } else if (r.action_type === "CREATE_INVOICE") {
        const warehouseId = getWarehouseIdForInvoice(p.invoice_type, r.branch_id);
        const movType = getMovementTypeForInvoice(p.movement_type || "sale", Boolean(p.is_return));
        const sign = getStockDeltaSign(movType);
        const items = Array.isArray(p.items) ? p.items : [];

        if (!items.length) {
          status = "NEEDS_OWNER_REVIEW";
          notes.push({ level: "ERROR", code: "EMPTY_ITEMS", message: "الفاتورة لا تحتوي على أصناف" });
        }

        for (const item of items) {
          const pid = Number(item.product_id);
          const vid = Number(item.variant_id || 0);
          const qty = Number(item.quantity || 0);
          if (!pid || qty <= 0) continue;

          const cur = await getProjectedStock(warehouseId, pid, vid);
          const projected = cur.qty + sign * qty;
          cur.qty = projected;
          if (sign < 0 && projected < 0) {
            status = "NEEDS_OWNER_REVIEW";
            notes.push({
              level: "WARN",
              code: "STOCK_DEFICIT",
              product_id: pid,
              product_name: cur.product_name,
              warehouse_id: warehouseId,
              requested: qty,
              projected_after: projected,
              message: `عجز مخزون محتمل للصنف (${cur.product_name}): الرصيد المتوقع بعد الدمج ${projected}`,
            });
          }
        }
      } else if (r.action_type === "UPDATE_INVOICE" || r.action_type === "DELETE_INVOICE") {
        // Per V3.2: All offline edits/deletes of pre-offline live invoices ALWAYS go to Owner Review!
        status = "NEEDS_OWNER_REVIEW";
        const targetId = Number(r.target_live_id);
        const invRes = await client.query(
          `SELECT id, branch_id, invoice_type, movement_type, total, paid_amount, remaining_amount,
                  COALESCE(invoice_revision, 0) AS invoice_revision, updated_at
           FROM invoices WHERE id = $1`,
          [targetId],
        );

        if (!invRes.rows.length) {
          notes.push({
            level: "ERROR",
            code: "LIVE_INVOICE_NOT_FOUND",
            message: `الفاتورة #${targetId} غير موجودة على السيرفر اللايف (ربما تم حذفها بالفعل)`,
          });
        } else {
          const liveInv = invRes.rows[0];
          if (Number(liveInv.branch_id) !== Number(r.branch_id)) {
            notes.push({
              level: "ERROR",
              code: "CROSS_BRANCH_FORBIDDEN",
              message: `ممنوع تعديل أو حذف فاتورة فرع آخر (#${targetId} تتبع فرع ${liveInv.branch_id}) أثناء الأوفلاين`,
            });
          } else {
            disputedLiveInvoiceIds.add(targetId);

            if (r.base_revision !== null && r.base_revision !== undefined && Number(liveInv.invoice_revision) !== Number(r.base_revision)) {
              notes.push({
                level: "CONFLICT",
                code: "REVISION_CONFLICT",
                base_revision: Number(r.base_revision),
                live_revision: Number(liveInv.invoice_revision),
                live_updated_at: liveInv.updated_at,
                message: `تعارض زمني: تم تعديل الفاتورة #${targetId} على اللايف أثناء الانقطاع (نسخة الديسكتوب ${r.base_revision} مقابل اللايف ${liveInv.invoice_revision})`,
              });
            } else {
              notes.push({
                level: "REVIEW",
                code: r.action_type === "DELETE_INVOICE" ? "OFFLINE_DELETE_REQUEST" : "OFFLINE_EDIT_REQUEST",
                message: `طلب ${r.action_type === "DELETE_INVOICE" ? "حذف" : "تعديل"} فاتورة #${targetId} من الأوفلاين — نسخة مطابقة (rev ${liveInv.invoice_revision}) وبانتظار اعتماد المالك`,
              });
            }

            // Aggregate Root Guard: check if any child cash_in was added after offline_started_at
            if (session.offline_started_at) {
              const childCash = await client.query(
                `SELECT id, amount, paid_amount, created_at FROM cash_in
                 WHERE invoice_id = $1 AND created_at > $2`,
                [targetId, session.offline_started_at],
              );
              if (childCash.rows.length > 0) {
                notes.push({
                  level: "CONFLICT",
                  code: "NEW_CHILD_PAYMENTS_DETECTED",
                  count: childCash.rows.length,
                  payments: childCash.rows,
                  message: `تحذير حرج: تم تسجيل ${childCash.rows.length} دفعة خزنة جديدة على الفاتورة #${targetId} على اللايف أثناء فترة الانقطاع`,
                });
              }
            }
          }
        }
      } else if (r.action_type === "CREATE_CASH_IN" || r.action_type === "CREATE_CASH_OUT") {
        if (!Number(p.amount) || Number(p.amount) <= 0) {
          status = "NEEDS_OWNER_REVIEW";
          notes.push({ level: "ERROR", code: "INVALID_AMOUNT", message: "مبلغ الحركة غير صالح" });
        }
      }

      // Dependency Chain Isolation: if an earlier request in this chain needs review, block this child too
      const grp = r._computed_group;
      if (blockedGroupMinSeq.has(grp) && r.seq > blockedGroupMinSeq.get(grp) && status === "VERIFIED") {
        status = "NEEDS_OWNER_REVIEW";
        notes.push({
          level: "WARN",
          code: "BLOCKED_BY_DEPENDENCY_CHAIN",
          message: "معلّقة تلقائياً لارتباطها بسلسلة اعتمادية تحتوي على عملية بانتظار مراجعة المالك",
        });
      }

      if (status === "NEEDS_OWNER_REVIEW" && !blockedGroupMinSeq.has(grp)) {
        blockedGroupMinSeq.set(grp, r.seq);
      }

      await client.query(
        `UPDATE offline_sync_requests
         SET dependency_group = $1,
             verification_status = $2,
             verification_notes = $3::jsonb,
             live_assigned_id = COALESCE($4, live_assigned_id),
             updated_at = NOW()
         WHERE id = $5`,
        [grp, status, JSON.stringify(notes), liveAssignedId, r.id],
      );
      r.verification_status = status;
      r.dependency_group = grp;
      r.verification_notes = notes;
    }

    // Lock disputed live invoices with under_sync_review = TRUE (Zero Offline Trap!)
    if (lockDisputedInvoices && disputedLiveInvoiceIds.size > 0) {
      await client.query(
        `UPDATE invoices SET under_sync_review = TRUE WHERE id = ANY($1::int[])`,
        [[...disputedLiveInvoiceIds]],
      );
    }

    await recomputeSessionCounters(client, sessionId);
    await client.query("COMMIT");

    return getSessionDetails(pool, sessionId);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function recomputeSessionCounters(client, sessionId) {
  const stats = (
    await client.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE verification_status = 'VERIFIED')::int AS verified_cnt,
         COUNT(*) FILTER (WHERE verification_status = 'NEEDS_OWNER_REVIEW')::int AS review_cnt,
         COUNT(*) FILTER (WHERE verification_status IN ('COMMITTED', 'DUPLICATE_SKIPPED'))::int AS committed_cnt,
         COUNT(*) FILTER (WHERE verification_status = 'REJECTED')::int AS rejected_cnt,
         COALESCE(SUM(CASE WHEN action_type = 'CREATE_INVOICE' THEN COALESCE((payload->>'total')::numeric, (payload->>'final_total')::numeric, 0) ELSE 0 END), 0) AS sales_total
       FROM offline_sync_requests WHERE session_id = $1`,
      [sessionId],
    )
  ).rows[0];

  let sessStatus = "STAGED";
  if (stats.total > 0 && stats.committed_cnt + stats.rejected_cnt === stats.total) {
    sessStatus = stats.committed_cnt > 0 ? "COMMITTED" : "REJECTED";
  } else if (stats.committed_cnt > 0 || stats.rejected_cnt > 0) {
    sessStatus = "PARTIALLY_COMMITTED";
  } else if (stats.review_cnt === 0 && stats.verified_cnt > 0) {
    sessStatus = "VERIFIED_READY";
  }

  await client.query(
    `UPDATE offline_sync_sessions
     SET status = $1,
         total_requests = $2,
         verified_count = $3,
         review_count = $4,
         committed_count = $5,
         rejected_count = $6,
         total_sales_amount = $7,
         updated_at = NOW()
     WHERE id = $8`,
    [
      sessStatus,
      stats.total,
      stats.verified_cnt,
      stats.review_cnt,
      stats.committed_cnt,
      stats.rejected_cnt,
      stats.sales_total,
      sessionId,
    ],
  );
}

/**
 * Stages an offline session's requests (Auto-Push to Staging) and runs Verification Engine.
 * If auto_commit_verified_creates = true, automatically commits clean VERIFIED CREATE_* requests.
 */
async function stageSession(pool, io, user, body) {
  const settings = await getOfflineSyncSettings(pool);
  const {
    session_uuid,
    device_id,
    device_name,
    branch_id: rawBranchId,
    offline_started_at,
    offline_ended_at,
    schema_version = 1,
    requests = [],
  } = body || {};

  if (Number(schema_version) < settings.schema_version) {
    throw Object.assign(new Error("إصدار قاعدة البيانات المحلية قديم — يرجى تحديث نسخة الديسكتوب أولاً"), {
      statusCode: 426,
      details: {
        schema_mismatch: true,
        client_schema_version: Number(schema_version),
        required_schema_version: settings.schema_version,
      },
    });
  }

  if (!isUuid(session_uuid) || !device_id || !Array.isArray(requests)) {
    throw Object.assign(new Error("بيانات جلسة المزامنة غير مكتملة (session_uuid, device_id, requests)"), {
      statusCode: 400,
    });
  }

  const isAdmin = user?.role === "admin";
  const branchId = isAdmin && rawBranchId ? Number(rawBranchId) : Number(user.branch_id);
  if (!branchId) {
    throw Object.assign(new Error("branch_id مطلوب"), { statusCode: 400 });
  }

  const client = await pool.connect();
  let sessionId;
  try {
    await client.query("BEGIN");

    const sessRes = await client.query(
      `INSERT INTO offline_sync_sessions (
         session_uuid, device_id, device_name, branch_id,
         offline_started_at, offline_ended_at, schema_version,
         created_by, created_by_name
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (session_uuid) DO UPDATE
       SET offline_ended_at = COALESCE(EXCLUDED.offline_ended_at, offline_sync_sessions.offline_ended_at),
           updated_at = NOW()
       RETURNING id`,
      [
        session_uuid,
        String(device_id).slice(0, 120),
        device_name ? String(device_name).slice(0, 200) : null,
        branchId,
        offline_started_at || null,
        offline_ended_at || new Date().toISOString(),
        Number(schema_version),
        user.id || null,
        user.full_name || user.username || null,
      ],
    );
    sessionId = sessRes.rows[0].id;

    // Sort strictly by local seq before inserting
    const sorted = [...requests].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
    for (let i = 0; i < sorted.length; i++) {
      const r = sorted[i];
      if (!isUuid(r.client_uuid)) {
        throw Object.assign(new Error(`client_uuid غير صالح للطلب رقم ${i + 1}`), { statusCode: 400 });
      }
      await client.query(
        `INSERT INTO offline_sync_requests (
           session_id, client_uuid, device_id, branch_id, seq,
           action_type, entity_type, local_temp_id, target_live_id,
           offline_ref, base_revision, action_timestamp,
           payload, before_snapshot, depends_on_uuids
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb)
         ON CONFLICT (client_uuid) DO NOTHING`,
        [
          sessionId,
          r.client_uuid,
          String(device_id).slice(0, 120),
          branchId,
          Number(r.seq || i + 1),
          String(r.action_type || "").toUpperCase(),
          String(r.entity_type || "").toLowerCase(),
          r.local_temp_id ? Number(r.local_temp_id) : null,
          r.target_live_id ? Number(r.target_live_id) : null,
          r.offline_ref ? String(r.offline_ref).slice(0, 64) : null,
          r.base_revision !== undefined && r.base_revision !== null ? Number(r.base_revision) : null,
          r.action_timestamp || null,
          JSON.stringify(r.payload || {}),
          r.before_snapshot ? JSON.stringify(r.before_snapshot) : null,
          JSON.stringify(Array.isArray(r.depends_on_uuids) ? r.depends_on_uuids : []),
        ],
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  // Run Verification Engine immediately after staging
  let verifiedSession = await verifySession(pool, sessionId, { lockDisputedInvoices: true });

  // Auto-commit clean VERIFIED CREATE_* requests ONLY if setting auto_commit_verified_creates = true
  let autoCommitResult = null;
  if (settings.auto_commit_verified_creates) {
    const eligibleIds = verifiedSession.requests
      .filter((r) => r.verification_status === "VERIFIED" && r.action_type.startsWith("CREATE_"))
      .map((r) => r.id);

    if (eligibleIds.length > 0) {
      autoCommitResult = await decideRequests(pool, io, user, {
        session_id: sessionId,
        request_ids: eligibleIds,
        decision: "APPROVE",
        decision_note: "Auto-committed by Live Verification Engine (auto_commit_verified_creates = true)",
        is_auto_commit: true,
      });
      verifiedSession = await getSessionDetails(pool, sessionId);
    }
  }

  if (io) {
    io.emit("offline_sync:session_staged", {
      session_id: sessionId,
      branch_id: branchId,
      status: verifiedSession.session.status,
      verified_count: verifiedSession.session.verified_count,
      review_count: verifiedSession.session.review_count,
    });
  }

  return {
    ...verifiedSession,
    auto_commit_enabled: settings.auto_commit_verified_creates,
    auto_commit_result: autoCommitResult,
  };
}

/**
 * Helper: Look up exact item cost_price snapshot from product_variants / products (matches POST /invoices/retail & /invoices).
 */
async function resolveOfflineItemCostPrice(client, productId, variantId, invoiceType, pkg) {
  const pid = Number(productId);
  if (!pid) return 0;
  const vid = Number(variantId || 0);
  const pRes = await client.query(
    `SELECT purchase_price, retail_purchase_price FROM products WHERE id = $1 LIMIT 1`,
    [pid],
  );
  const pRow = pRes.rows[0] || {};
  let vRow = null;
  if (vid > 0) {
    const vRes = await client.query(
      `SELECT purchase_price, retail_purchase_price FROM product_variants WHERE id = $1 LIMIT 1`,
      [vid],
    );
    vRow = vRes.rows[0] || null;
  } else if (pkg) {
    const vRes = await client.query(
      `SELECT purchase_price, retail_purchase_price FROM product_variants
       WHERE product_id = $1 AND (retail_package = $2 OR wholesale_package = $2 OR label = $2)
       LIMIT 1`,
      [pid, pkg],
    );
    vRow = vRes.rows[0] || null;
  }
  const vRetail = Number(vRow?.retail_purchase_price || 0);
  const pRetail = Number(pRow.retail_purchase_price || 0);
  const vPurch = Number(vRow?.purchase_price || 0);
  const pPurch = Number(pRow.purchase_price || 0);

  if (invoiceType === "retail") {
    return vRetail || pRetail || vPurch || pPurch || 0;
  }
  return vPurch || pPurch || vRetail || pRetail || 0;
}

/**
 * Helper: Execute a single CREATE_INVOICE inside an active transaction with TOCTOU stock locks.
 */
async function executeCreateInvoice(client, reqRow, tempIdMap, user) {
  const p = reqRow.payload || {};
  const branchId = Number(reqRow.branch_id);
  const invoiceType = p.invoice_type || (branchId === 1 ? "retail" : "wholesale");
  const movementType = p.movement_type || "sale";
  const isReturn = Boolean(p.is_return);
  const warehouseId = getWarehouseIdForInvoice(invoiceType, branchId);
  const items = Array.isArray(p.items) ? p.items : [];
  const rawExtras = Array.isArray(p.extras) ? p.extras : [];

  // Deduplicate check inside tx
  const dup = await client.query(`SELECT id FROM invoices WHERE client_uuid = $1 LIMIT 1`, [reqRow.client_uuid]);
  if (dup.rows.length) {
    return { live_id: dup.rows[0].id, deduplicated: true };
  }

  // Resolve customer_id (remap temp 900M+ IDs via tempIdMap, or match existing live customer by name/phone)
  let customerId = p.customer_id ? Number(p.customer_id) : null;
  if (customerId && customerId >= 900000000) {
    customerId = tempIdMap.customer.get(customerId) || null;
  }
  if (!customerId && movementType !== "purchase" && p.customer_name && String(p.customer_name).trim()) {
    const cMatch = await client.query(
      `SELECT id FROM customers WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`,
      [String(p.customer_name)],
    );
    if (cMatch.rows.length) customerId = cMatch.rows[0].id;
  }

  // Lock stock rows for all items (consistent order by product_id to prevent deadlocks)
  const sortedItems = [...items].sort((a, b) => Number(a.product_id) - Number(b.product_id));

  for (const item of sortedItems) {
    const pid = Number(item.product_id);
    const vid = Number(item.variant_id || 0);
    if (!pid) continue;
    await client.query(
      `INSERT INTO stock (warehouse_id, product_id, variant_id, quantity)
       VALUES ($1, $2, $3, 0)
       ON CONFLICT (warehouse_id, product_id, variant_id) DO NOTHING`,
      [warehouseId, pid, vid],
    );
    await client.query(
      `SELECT quantity FROM stock WHERE warehouse_id = $1 AND product_id = $2 AND COALESCE(variant_id, 0) = $3 FOR UPDATE`,
      [warehouseId, pid, vid],
    );
  }

  const normalizedExtras = rawExtras
    .filter((ex) => ex && String(ex.description || "").trim() && Number(ex.quantity || 0) > 0)
    .map((ex) => {
      const qty = Number(ex.quantity || 0);
      const price = Number(ex.price || 0);
      return {
        description: String(ex.description).trim(),
        quantity: qty,
        price,
        total: Math.round(qty * price * 100) / 100,
      };
    });
  const extrasTotal = Math.round(normalizedExtras.reduce((s, e) => s + e.total, 0) * 100) / 100;

  const subtotal = Number(p.subtotal ?? p.total_before_discount ?? p.total ?? p.final_total ?? 0);
  const total = Number(p.total ?? p.final_total ?? subtotal);
  const paidAmount = Number(p.paid_amount || 0);
  const previousBalance = Number(p.previous_balance || 0);
  const additionalAmount =
    invoiceType === "retail" && extrasTotal > 0
      ? extrasTotal
      : Number(p.additional_amount || 0);
  const manualDiscount = Number(p.manual_discount ?? p.extra_discount ?? 0);
  const discountTotal =
    p.discount_total !== undefined
      ? Number(p.discount_total)
      : Number(p.items_discount || 0) + manualDiscount;
  const remainingAmount =
    p.remaining_amount !== undefined
      ? Number(p.remaining_amount)
      : Math.round((total + previousBalance + additionalAmount - paidAmount) * 100) / 100;
  const paymentStatus = remainingAmount <= 0 ? "paid" : paidAmount > 0 ? "partial" : "unpaid";

  const invRes = await client.query(
    `INSERT INTO invoices (
       branch_id, invoice_type, movement_type, invoice_date,
       customer_id, customer_name, customer_phone,
       previous_balance, additional_amount, subtotal,
       manual_discount, discount_total, total,
       paid_amount, remaining_amount, payment_status,
       apply_items_discount, is_return,
       created_by, created_by_name,
       supplier_id, supplier_name, supplier_phone,
       notes, cash_breakdown, invoice_source,
       client_uuid, offline_ref
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
     RETURNING id`,
    [
      branchId,
      invoiceType,
      movementType,
      p.invoice_date || new Date().toISOString().slice(0, 10),
      customerId,
      p.customer_name || null,
      p.customer_phone || null,
      previousBalance,
      additionalAmount,
      subtotal,
      manualDiscount,
      discountTotal,
      total,
      paidAmount,
      remainingAmount,
      paymentStatus,
      Boolean(p.apply_items_discount),
      isReturn,
      p.created_by || user?.id || null,
      p.created_by_name || user?.full_name || user?.username || null,
      p.supplier_id || null,
      p.supplier_name || null,
      p.supplier_phone || null,
      p.notes || null,
      p.cash_breakdown ? JSON.stringify(p.cash_breakdown) : null,
      "offline_mirror",
      reqRow.client_uuid,
      reqRow.offline_ref || null,
    ],
  );
  const liveInvoiceId = invRes.rows[0].id;

  // Insert invoice_items + stock_movements + atomic stock update (matches POST /invoices/retail & /invoices 100%)
  for (const item of sortedItems) {
    const pid = Number(item.product_id);
    const vid = Number(item.variant_id || 0);
    const qty = Number(item.quantity || 0);
    const price = Number(item.price || 0);
    const disc = Number(item.discount || 0);
    const lineTotal =
      item.total !== undefined
        ? Number(item.total)
        : Math.round((price * qty - disc * qty) * 100) / 100;
    const itemIsReturn = Boolean(item.is_return);
    const costPrice =
      item.cost_price !== undefined && item.cost_price !== null
        ? Number(item.cost_price)
        : await resolveOfflineItemCostPrice(client, pid, vid, invoiceType, item.package || null);

    await client.query(
      `INSERT INTO invoice_items (
         invoice_id, product_id, quantity, price, product_name,
         unit, discount, total, notes, package, variant_id, is_return, cost_price,
         is_clearance, clearance_offer_id, clearance_original_price, clearance_commission, clearance_no_return
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        liveInvoiceId,
        pid,
        qty,
        price,
        item.product_name || item.name || "",
        item.unit || null,
        disc,
        lineTotal,
        item.notes || null,
        item.package || "",
        vid,
        itemIsReturn,
        costPrice,
        Boolean(item.is_clearance),
        item.clearance_offer_id || null,
        item.clearance_original_price ?? null,
        Number(item.clearance_commission || 0),
        Boolean(item.clearance_no_return),
      ],
    );

    const itemMovType = getMovementTypeForInvoice(movementType, itemIsReturn || isReturn);
    const itemSign = getStockDeltaSign(itemMovType);
    if (pid && qty > 0 && itemSign !== 0) {
      await client.query(
        `INSERT INTO stock_movements (
           warehouse_id, product_id, variant_id, movement_type, quantity,
           reference_type, reference_id, invoice_id, note, created_by, created_by_name
         )
         VALUES ($1,$2,$3,$4,$5,'invoice',$6,$6,$7,$8,$9)`,
        [
          warehouseId,
          pid,
          vid,
          itemMovType,
          qty,
          liveInvoiceId,
          reqRow.offline_ref ? `مزامنة أوفلاين (${reqRow.offline_ref})` : null,
          p.created_by || user?.id || null,
          p.created_by_name || user?.full_name || user?.username || null,
        ],
      );

      await client.query(
        `UPDATE stock
         SET quantity = quantity + $1, updated_at = NOW()
         WHERE warehouse_id = $2 AND product_id = $3 AND COALESCE(variant_id, 0) = $4`,
        [itemSign * qty, warehouseId, pid, vid],
      );
    }
  }

  // Insert invoice_extras if present
  for (const ex of normalizedExtras) {
    await client.query(
      `INSERT INTO invoice_extras (invoice_id, description, quantity, price, total)
       VALUES ($1, $2, $3, $4, $5)`,
      [liveInvoiceId, ex.description, ex.quantity, ex.price, ex.total],
    );
  }

  // Sync linked cash_in for sale invoices with paid_amount > 0
  if (movementType === "sale" && !isReturn && paidAmount > 0) {
    await client.query(
      `INSERT INTO cash_in (
         branch_id, invoice_id, customer_id, customer_name,
         transaction_date, source_type, amount, paid_amount, remaining_amount,
         description, notes, offline_ref
       )
       VALUES ($1,$2,$3,$4,$5,'invoice',$6,$7,$8,$9,$10,$11)`,
      [
        branchId,
        liveInvoiceId,
        customerId,
        p.customer_name || "عميل نقدي",
        p.invoice_date || new Date().toISOString().slice(0, 10),
        total + previousBalance + additionalAmount,
        paidAmount,
        remainingAmount,
        `فاتورة ${invoiceType === "retail" ? "قطاعي" : "جملة"} #${liveInvoiceId}${reqRow.offline_ref ? ` (${reqRow.offline_ref})` : ""}`,
        p.notes || null,
        reqRow.offline_ref || null,
      ],
    );
  }

  return { live_id: liveInvoiceId, deduplicated: false };
}

/**
 * Helper: Execute UPDATE_INVOICE on a pre-offline live invoice with TOCTOU SELECT FOR UPDATE.
 */
async function executeUpdateInvoice(client, reqRow, user, forceOverrideConflict) {
  const targetId = Number(reqRow.target_live_id);
  const invRes = await client.query(
    `SELECT * FROM invoices WHERE id = $1 FOR UPDATE`,
    [targetId],
  );
  if (!invRes.rows.length) {
    throw Object.assign(new Error(`الفاتورة #${targetId} غير موجودة على اللايف`), { statusCode: 404 });
  }
  const liveInv = invRes.rows[0];
  if (Number(liveInv.branch_id) !== Number(reqRow.branch_id)) {
    throw Object.assign(new Error(`ممنوع تعديل فاتورة فرع آخر (#${targetId})`), { statusCode: 403 });
  }

  // TOCTOU Check: verify invoice_revision didn't change between verify & commit!
  if (
    !forceOverrideConflict &&
    reqRow.base_revision !== null &&
    reqRow.base_revision !== undefined &&
    Number(liveInv.invoice_revision || 0) !== Number(reqRow.base_revision)
  ) {
    throw Object.assign(
      new Error(`409 TOCTOU Conflict: تغيّرت الفاتورة #${targetId} على اللايف قبل التنفيذ (rev ${liveInv.invoice_revision} != ${reqRow.base_revision})`),
      { statusCode: 409, code: "TOCTOU_REVISION_CONFLICT" },
    );
  }

  const p = reqRow.payload || {};
  const warehouseId = getWarehouseIdForInvoice(liveInv.invoice_type, liveInv.branch_id);
  const movType = getMovementTypeForInvoice(liveInv.movement_type, Boolean(liveInv.is_return));
  const sign = getStockDeltaSign(movType);

  // 1. Reverse old movements cleanly
  const oldMovs = (
    await client.query(
      `SELECT id, warehouse_id, product_id, COALESCE(variant_id, 0) AS variant_id, movement_type, quantity
       FROM stock_movements WHERE invoice_id = $1 FOR UPDATE`,
      [targetId],
    )
  ).rows;

  for (const m of oldMovs) {
    const oldSign = getStockDeltaSign(m.movement_type);
    if (oldSign !== 0) {
      await client.query(
        `UPDATE stock SET quantity = quantity - $1, updated_at = NOW()
         WHERE warehouse_id = $2 AND product_id = $3 AND COALESCE(variant_id, 0) = $4`,
        [oldSign * Number(m.quantity), m.warehouse_id, m.product_id, m.variant_id],
      );
    }
  }
  await client.query(`DELETE FROM stock_movements WHERE invoice_id = $1`, [targetId]);
  await client.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [targetId]);

  // 2. Apply new items & movements
  const items = Array.isArray(p.items) ? p.items : [];
  for (const item of items) {
    const pid = Number(item.product_id);
    const vid = Number(item.variant_id || 0);
    const qty = Number(item.quantity || 0);
    const price = Number(item.price || 0);
    const disc = Number(item.discount || 0);
    const lineTotal =
      item.total !== undefined
        ? Number(item.total)
        : Math.round((price * qty - disc * qty) * 100) / 100;
    const itemIsReturn = Boolean(item.is_return);
    const costPrice =
      item.cost_price !== undefined && item.cost_price !== null
        ? Number(item.cost_price)
        : await resolveOfflineItemCostPrice(client, pid, vid, liveInv.invoice_type, item.package || null);

    await client.query(
      `INSERT INTO invoice_items (
         invoice_id, product_id, quantity, price, product_name,
         unit, discount, total, notes, package, variant_id, is_return, cost_price,
         is_clearance, clearance_offer_id, clearance_original_price, clearance_commission, clearance_no_return
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        targetId,
        pid,
        qty,
        price,
        item.product_name || item.name || "",
        item.unit || null,
        disc,
        lineTotal,
        item.notes || null,
        item.package || "",
        vid,
        itemIsReturn,
        costPrice,
        Boolean(item.is_clearance),
        item.clearance_offer_id || null,
        item.clearance_original_price ?? null,
        Number(item.clearance_commission || 0),
        Boolean(item.clearance_no_return),
      ],
    );

    const itemMovType = getMovementTypeForInvoice(liveInv.movement_type, itemIsReturn || Boolean(liveInv.is_return));
    const itemSign = getStockDeltaSign(itemMovType);
    if (pid && qty > 0 && itemSign !== 0) {
      await client.query(
        `INSERT INTO stock (warehouse_id, product_id, variant_id, quantity)
         VALUES ($1, $2, $3, 0)
         ON CONFLICT (warehouse_id, product_id, variant_id) DO NOTHING`,
        [warehouseId, pid, vid],
      );
      await client.query(
        `INSERT INTO stock_movements (
           warehouse_id, product_id, variant_id, movement_type, quantity,
           reference_type, reference_id, invoice_id, note, created_by, created_by_name
         )
         VALUES ($1,$2,$3,$4,$5,'invoice',$6,$6,$7,$8,$9)`,
        [
          warehouseId,
          pid,
          vid,
          itemMovType,
          qty,
          targetId,
          `اعتماد تعديل أوفلاين (${reqRow.offline_ref || reqRow.client_uuid.slice(0, 8)})`,
          user?.id || null,
          user?.full_name || user?.username || null,
        ],
      );
      await client.query(
        `UPDATE stock SET quantity = quantity + $1, updated_at = NOW()
         WHERE warehouse_id = $2 AND product_id = $3 AND COALESCE(variant_id, 0) = $4`,
        [itemSign * qty, warehouseId, pid, vid],
      );
    }
  }

  // 3. Update invoice header + bump invoice_revision + unlock under_sync_review
  const subtotal = Number(p.subtotal ?? p.total_before_discount ?? liveInv.subtotal);
  const total = Number(p.total ?? p.final_total ?? liveInv.total);
  const paidAmount = Number(p.paid_amount ?? liveInv.paid_amount);
  const remainingAmount =
    p.remaining_amount !== undefined
      ? Number(p.remaining_amount)
      : Math.round((total + Number(liveInv.previous_balance || 0) + Number(liveInv.additional_amount || 0) - paidAmount) * 100) / 100;
  const paymentStatus = remainingAmount <= 0 ? "paid" : paidAmount > 0 ? "partial" : "unpaid";

  await client.query(
    `UPDATE invoices
     SET subtotal = $1,
         total = $2,
         paid_amount = $3,
         remaining_amount = $4,
         payment_status = $5,
         notes = COALESCE($6, notes),
         invoice_revision = COALESCE(invoice_revision, 0) + 1,
         under_sync_review = FALSE,
         updated_by = $7,
         updated_by_name = $8,
         updated_at = NOW()
     WHERE id = $9`,
    [
      subtotal,
      total,
      paidAmount,
      remainingAmount,
      paymentStatus,
      p.notes !== undefined ? p.notes : null,
      user?.id || null,
      user?.full_name || user?.username || null,
      targetId,
    ],
  );

  // Sync linked invoice cash_in if exists
  await client.query(
    `UPDATE cash_in
     SET amount = $1, paid_amount = $2, remaining_amount = $3, updated_at = NOW()
     WHERE invoice_id = $4 AND source_type = 'invoice'`,
    [
      total + Number(liveInv.previous_balance || 0) + Number(liveInv.additional_amount || 0),
      paidAmount,
      remainingAmount,
      targetId,
    ],
  );

  return { live_id: targetId, updated: true };
}

/**
 * Helper: Execute DELETE_INVOICE with TOCTOU SELECT FOR UPDATE.
 */
async function executeDeleteInvoice(client, reqRow, forceOverrideConflict) {
  const targetId = Number(reqRow.target_live_id);
  const invRes = await client.query(`SELECT * FROM invoices WHERE id = $1 FOR UPDATE`, [targetId]);
  if (!invRes.rows.length) {
    return { live_id: targetId, already_deleted: true };
  }
  const liveInv = invRes.rows[0];
  if (Number(liveInv.branch_id) !== Number(reqRow.branch_id)) {
    throw Object.assign(new Error(`ممنوع حذف فاتورة فرع آخر (#${targetId})`), { statusCode: 403 });
  }
  if (
    !forceOverrideConflict &&
    reqRow.base_revision !== null &&
    reqRow.base_revision !== undefined &&
    Number(liveInv.invoice_revision || 0) !== Number(reqRow.base_revision)
  ) {
    throw Object.assign(
      new Error(`409 TOCTOU Conflict: تغيّرت الفاتورة #${targetId} على اللايف قبل الحذف (rev ${liveInv.invoice_revision} != ${reqRow.base_revision})`),
      { statusCode: 409, code: "TOCTOU_REVISION_CONFLICT" },
    );
  }

  const movs = (
    await client.query(
      `SELECT warehouse_id, product_id, COALESCE(variant_id, 0) AS variant_id, movement_type, quantity
       FROM stock_movements WHERE invoice_id = $1 FOR UPDATE`,
      [targetId],
    )
  ).rows;

  for (const m of movs) {
    const sign = getStockDeltaSign(m.movement_type);
    if (sign !== 0) {
      await client.query(
        `UPDATE stock SET quantity = quantity - $1, updated_at = NOW()
         WHERE warehouse_id = $2 AND product_id = $3 AND COALESCE(variant_id, 0) = $4`,
        [sign * Number(m.quantity), m.warehouse_id, m.product_id, m.variant_id],
      );
    }
  }

  await client.query(`DELETE FROM cash_in WHERE invoice_id = $1`, [targetId]);
  await client.query(`DELETE FROM cash_out WHERE invoice_id = $1`, [targetId]);
  await client.query(`DELETE FROM stock_movements WHERE invoice_id = $1`, [targetId]);
  await client.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [targetId]);
  await client.query(`DELETE FROM invoices WHERE id = $1`, [targetId]);

  return { live_id: targetId, deleted: true };
}

/**
 * Owner/Branch decision endpoint: APPROVE or REJECT staged requests.
 * Enforces Tiered Authorization, Dependency Integrity, TOCTOU SELECT FOR UPDATE, and Cash Variance Alerts.
 */
async function decideRequests(pool, io, user, body) {
  const {
    session_id,
    request_ids = [],
    decision, // 'APPROVE' | 'REJECT'
    decision_note = "",
    force_override_conflict = false,
    is_auto_commit = false,
  } = body || {};

  if (!["APPROVE", "REJECT"].includes(decision)) {
    throw Object.assign(new Error("decision must be APPROVE or REJECT"), { statusCode: 400 });
  }
  if (!Array.isArray(request_ids) || request_ids.length === 0) {
    throw Object.assign(new Error("request_ids مطلوبة"), { statusCode: 400 });
  }

  const isAdmin = user?.role === "admin";
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const reqRes = await client.query(
      `SELECT * FROM offline_sync_requests WHERE id = ANY($1::int[]) ORDER BY seq ASC, id ASC FOR UPDATE`,
      [request_ids.map(Number)],
    );
    if (!reqRes.rows.length) {
      throw Object.assign(new Error("لا توجد طلبات مطابقة"), { statusCode: 404 });
    }

    const selected = reqRes.rows;
    const resolvedSessionId = session_id || selected[0].session_id;

    // Tiered Authorization Check
    for (const r of selected) {
      if (!isAdmin && Number(r.branch_id) !== Number(user.branch_id)) {
        throw Object.assign(new Error("غير مصرح باعتماد طلبات فرع آخر"), { statusCode: 403 });
      }
      const needsAdmin =
        decision === "REJECT" ||
        r.verification_status === "NEEDS_OWNER_REVIEW" ||
        r.action_type === "UPDATE_INVOICE" ||
        r.action_type === "DELETE_INVOICE" ||
        Boolean(force_override_conflict);
      if (needsAdmin && !isAdmin && !is_auto_commit) {
        throw Object.assign(
          new Error("هذا القرار يتطلب صلاحية المالك/الأدمن (Admin Approval)"),
          { statusCode: 403 },
        );
      }
    }

    // Build tempIdMap from already committed requests in this session
    const committedPrev = (
      await client.query(
        `SELECT entity_type, local_temp_id, live_assigned_id
         FROM offline_sync_requests
         WHERE session_id = $1 AND verification_status IN ('COMMITTED', 'DUPLICATE_SKIPPED') AND local_temp_id IS NOT NULL AND live_assigned_id IS NOT NULL`,
        [resolvedSessionId],
      )
    ).rows;
    const tempIdMap = { customer: new Map(), invoice: new Map() };
    for (const row of committedPrev) {
      if (row.entity_type === "customer") tempIdMap.customer.set(Number(row.local_temp_id), Number(row.live_assigned_id));
      if (row.entity_type === "invoice") tempIdMap.invoice.set(Number(row.local_temp_id), Number(row.live_assigned_id));
    }

    const results = [];
    const varianceAlertsCreated = [];

    if (decision === "REJECT") {
      for (const r of selected) {
        if (["COMMITTED", "REJECTED"].includes(r.verification_status)) continue;

        await client.query(
          `UPDATE offline_sync_requests
           SET verification_status = 'REJECTED',
               decided_by = $1, decided_by_name = $2, decided_at = NOW(), decision_note = $3, updated_at = NOW()
           WHERE id = $4`,
          [user?.id || null, user?.full_name || user?.username || null, decision_note || "تم الرفض من المالك", r.id],
        );

        // Unlock under_sync_review if this was the last pending request on target_live_id
        if (r.target_live_id) {
          const otherPending = await client.query(
            `SELECT id FROM offline_sync_requests
             WHERE target_live_id = $1 AND id != $2 AND verification_status IN ('PENDING_VERIFICATION', 'NEEDS_OWNER_REVIEW', 'VERIFIED')`,
            [r.target_live_id, r.id],
          );
          if (!otherPending.rows.length) {
            await client.query(`UPDATE invoices SET under_sync_review = FALSE WHERE id = $1`, [r.target_live_id]);
          }
        }

        // Cash Variance Alert Safeguard for rejected cash-impacting offline requests!
        const p = r.payload || {};
        const before = r.before_snapshot || {};
        let cashImpact = 0;
        if (r.action_type === "DELETE_INVOICE") {
          cashImpact = Number(before.paid_amount || p.paid_amount || 0);
        } else if (r.action_type === "UPDATE_INVOICE") {
          cashImpact = Math.abs(Number(before.paid_amount || 0) - Number(p.paid_amount || 0));
        } else if (r.action_type === "CREATE_CASH_IN" || r.action_type === "CREATE_CASH_OUT") {
          cashImpact = Number(p.amount || 0);
        }

        if (cashImpact > 0) {
          const alertRes = await client.query(
            `INSERT INTO offline_cash_variance_alerts (
               request_id, session_id, branch_id, invoice_id, offline_ref, expected_cash_impact, reason
             )
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             RETURNING id, expected_cash_impact`,
            [
              r.id,
              resolvedSessionId,
              r.branch_id,
              r.target_live_id || null,
              r.offline_ref || null,
              cashImpact,
              `تنبيه تسوية خزنة: تم رفض طلب أوفلاين (${r.action_type}) ذو أثر نقدي فعلي محتمل بقيمة ${cashImpact} ج.م — يرجى مراجعة درج الفرع.`,
            ],
          );
          varianceAlertsCreated.push(alertRes.rows[0]);
        }

        results.push({ request_id: r.id, status: "REJECTED" });
      }
    } else {
      // APPROVE: Sort strictly in Topological Order + seq ASC
      const topoSorted = [...selected].sort((a, b) => {
        const pa = ACTION_PRIORITY[a.action_type] || 99;
        const pb = ACTION_PRIORITY[b.action_type] || 99;
        return pa !== pb ? pa - pb : Number(a.seq) - Number(b.seq);
      });

      // Dependency Integrity Guard: ensure no selected request references an uncommitted temp parent not in this batch
      const selectedTempIds = new Set(topoSorted.filter((r) => r.local_temp_id).map((r) => `${r.entity_type}:${r.local_temp_id}`));
      for (const r of topoSorted) {
        const p = r.payload || {};
        if (p.customer_id && Number(p.customer_id) >= 900000000) {
          const cid = Number(p.customer_id);
          if (!tempIdMap.customer.has(cid) && !selectedTempIds.has(`customer:${cid}`)) {
            throw Object.assign(
              new Error(`لا يمكن اعتماد الطلب #${r.id} قبل اعتماد العميل المؤقت المرتبط به (${cid})`),
              { statusCode: 400 },
            );
          }
        }
        if (p.invoice_id && Number(p.invoice_id) >= 900000000) {
          const iid = Number(p.invoice_id);
          if (!tempIdMap.invoice.has(iid) && !selectedTempIds.has(`invoice:${iid}`)) {
            throw Object.assign(
              new Error(`لا يمكن اعتماد الطلب #${r.id} قبل اعتماد الفاتورة المؤقتة المرتبطة به (${iid})`),
              { statusCode: 400 },
            );
          }
        }
      }

      for (const r of topoSorted) {
        if (["COMMITTED", "DUPLICATE_SKIPPED"].includes(r.verification_status)) {
          results.push({ request_id: r.id, status: r.verification_status, live_assigned_id: r.live_assigned_id });
          continue;
        }

        const p = r.payload || {};
        let execResult = null;

        if (r.action_type === "CREATE_CUSTOMER") {
          const dup = await client.query(`SELECT id FROM customers WHERE client_uuid = $1 LIMIT 1`, [r.client_uuid]);
          if (dup.rows.length) {
            execResult = { live_id: dup.rows[0].id, deduplicated: true };
          } else {
            const cRes = await client.query(
              `INSERT INTO customers (name, phone, customer_type, apply_items_discount, is_market_customer, client_uuid, offline_ref)
               VALUES ($1,$2,$3,$4,$5,$6,$7)
               RETURNING id`,
              [
                p.name,
                p.phone || null,
                p.customer_type || (Number(r.branch_id) === 1 ? "retail" : "wholesale"),
                Boolean(p.apply_items_discount),
                Boolean(p.is_market_customer),
                r.client_uuid,
                r.offline_ref || null,
              ],
            );
            execResult = { live_id: cRes.rows[0].id, deduplicated: false };
          }
          if (r.local_temp_id) tempIdMap.customer.set(Number(r.local_temp_id), Number(execResult.live_id));
        } else if (r.action_type === "CREATE_INVOICE") {
          execResult = await executeCreateInvoice(client, r, tempIdMap, user);
          if (r.local_temp_id) tempIdMap.invoice.set(Number(r.local_temp_id), Number(execResult.live_id));
        } else if (r.action_type === "UPDATE_INVOICE") {
          execResult = await executeUpdateInvoice(client, r, user, Boolean(force_override_conflict));
        } else if (r.action_type === "DELETE_INVOICE") {
          execResult = await executeDeleteInvoice(client, r, Boolean(force_override_conflict));
        } else if (r.action_type === "CREATE_CASH_IN") {
          const dup = await client.query(`SELECT id FROM cash_in WHERE client_uuid = $1 LIMIT 1`, [r.client_uuid]);
          if (dup.rows.length) {
            execResult = { live_id: dup.rows[0].id, deduplicated: true };
          } else {
            let cid = p.customer_id ? Number(p.customer_id) : null;
            if (cid && cid >= 900000000) cid = tempIdMap.customer.get(cid) || null;
            let iid = p.invoice_id ? Number(p.invoice_id) : null;
            if (iid && iid >= 900000000) iid = tempIdMap.invoice.get(iid) || null;

            const cinRes = await client.query(
              `INSERT INTO cash_in (
                 branch_id, transaction_date, source_type, customer_id, invoice_id,
                 customer_name, description, amount, paid_amount, remaining_amount,
                 notes, client_uuid, offline_ref
               )
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
               RETURNING id`,
              [
                r.branch_id,
                p.transaction_date || new Date().toISOString().slice(0, 10),
                p.source_type || "manual",
                cid,
                iid,
                p.customer_name || "وارد يدوي",
                p.description || null,
                Number(p.amount),
                Number(p.paid_amount ?? p.amount),
                Number(p.remaining_amount || 0),
                p.notes || null,
                r.client_uuid,
                r.offline_ref || null,
              ],
            );
            execResult = { live_id: cinRes.rows[0].id, deduplicated: false };
          }
        } else if (r.action_type === "CREATE_CASH_OUT") {
          const dup = await client.query(`SELECT id FROM cash_out WHERE client_uuid = $1 LIMIT 1`, [r.client_uuid]);
          if (dup.rows.length) {
            execResult = { live_id: dup.rows[0].id, deduplicated: true };
          } else {
            const txDate = p.transaction_date || p.date || new Date().toISOString().slice(0, 10);
            const permNo = p.permission_number || `${txDate.replace(/-/g, "").slice(2)}-${Math.floor(1000 + Math.random() * 9000)}`;
            const coutRes = await client.query(
              `INSERT INTO cash_out (
                 branch_id, name, amount, notes, transaction_date,
                 permission_number, entry_type, supplier_id, client_uuid, offline_ref
               )
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               RETURNING id`,
              [
                r.branch_id,
                p.name || "منصرف أوفلاين",
                Number(p.amount),
                p.notes || null,
                txDate,
                permNo,
                p.entry_type || "expense",
                p.supplier_id || null,
                r.client_uuid,
                r.offline_ref || null,
              ],
            );
            execResult = { live_id: coutRes.rows[0].id, deduplicated: false };
          }
        } else {
          throw Object.assign(new Error(`نوع طلب غير مدعوم: ${r.action_type}`), { statusCode: 400 });
        }

        await client.query(
          `UPDATE offline_sync_requests
           SET verification_status = $1,
               live_assigned_id = $2,
               live_result = $3::jsonb,
               decided_by = $4,
               decided_by_name = $5,
               decided_at = NOW(),
               decision_note = $6,
               updated_at = NOW()
           WHERE id = $7`,
          [
            execResult?.deduplicated ? "DUPLICATE_SKIPPED" : "COMMITTED",
            execResult?.live_id || null,
            JSON.stringify(execResult || {}),
            user?.id || null,
            user?.full_name || user?.username || null,
            decision_note || "تم الاعتماد والدمج بنجاح",
            r.id,
          ],
        );

        results.push({
          request_id: r.id,
          client_uuid: r.client_uuid,
          offline_ref: r.offline_ref,
          status: execResult?.deduplicated ? "DUPLICATE_SKIPPED" : "COMMITTED",
          live_assigned_id: execResult?.live_id || null,
        });
      }
    }

    await recomputeSessionCounters(client, resolvedSessionId);
    await client.query("COMMIT");

    if (io) {
      io.emit("offline_sync:requests_decided", {
        session_id: resolvedSessionId,
        decision,
        results,
        variance_alerts: varianceAlertsCreated,
      });
      if (decision === "APPROVE") {
        io.emit("invoices:updated", { source: "offline_sync", session_id: resolvedSessionId });
        io.emit("cash:updated", { source: "offline_sync", session_id: resolvedSessionId });
        io.emit("stock:updated", { source: "offline_sync", session_id: resolvedSessionId });
      }
    }

    return {
      ok: true,
      session_id: resolvedSessionId,
      decision,
      results,
      variance_alerts: varianceAlertsCreated,
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getSessionDetails(pool, sessionId) {
  const sessRes = await pool.query(`SELECT * FROM offline_sync_sessions WHERE id = $1`, [sessionId]);
  if (!sessRes.rows.length) {
    throw Object.assign(new Error("جلسة المزامنة غير موجودة"), { statusCode: 404 });
  }
  const reqRes = await pool.query(
    `SELECT * FROM offline_sync_requests WHERE session_id = $1 ORDER BY seq ASC, id ASC`,
    [sessionId],
  );
  const alertsRes = await pool.query(
    `SELECT * FROM offline_cash_variance_alerts WHERE session_id = $1 ORDER BY id DESC`,
    [sessionId],
  );
  return {
    session: sessRes.rows[0],
    requests: reqRes.rows,
    variance_alerts: alertsRes.rows,
  };
}

async function listSessions(pool, user, { branch_id, status, limit = 50 } = {}) {
  const isAdmin = user?.role === "admin";
  const effectiveBranch = isAdmin ? (branch_id ? Number(branch_id) : null) : Number(user.branch_id);
  const params = [];
  const conds = [];
  if (effectiveBranch) {
    params.push(effectiveBranch);
    conds.push(`branch_id = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conds.push(`status = $${params.length}`);
  }
  params.push(Math.min(Number(limit) || 50, 200));
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = (
    await pool.query(
      `SELECT * FROM offline_sync_sessions ${where} ORDER BY staged_at DESC LIMIT $${params.length}`,
      params,
    )
  ).rows;
  return { sessions: rows };
}

/**
 * Powers the Live Web "Pending Staging Banner" (Branch-Scoped).
 */
async function getBranchPendingSummary(pool, branchId) {
  const res = (
    await pool.query(
      `SELECT
         COUNT(*)::int AS pending_count,
         COUNT(*) FILTER (WHERE action_type = 'CREATE_INVOICE')::int AS pending_invoices_count,
         COUNT(*) FILTER (WHERE verification_status = 'NEEDS_OWNER_REVIEW')::int AS needs_review_count,
         COALESCE(SUM(CASE WHEN action_type = 'CREATE_INVOICE' THEN COALESCE((payload->>'total')::numeric, (payload->>'final_total')::numeric, 0) ELSE 0 END), 0) AS pending_sales_total
       FROM offline_sync_requests
       WHERE branch_id = $1
         AND verification_status IN ('PENDING_VERIFICATION', 'VERIFIED', 'NEEDS_OWNER_REVIEW')`,
      [Number(branchId)],
    )
  ).rows[0];

  const alerts = (
    await pool.query(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(expected_cash_impact), 0) AS total_impact
       FROM offline_cash_variance_alerts
       WHERE branch_id = $1 AND status = 'OPEN'`,
      [Number(branchId)],
    )
  ).rows[0];

  return {
    branch_id: Number(branchId),
    pending_count: res.pending_count,
    pending_invoices_count: res.pending_invoices_count,
    needs_review_count: res.needs_review_count,
    pending_sales_total: Number(res.pending_sales_total),
    open_cash_variance_alerts: alerts.cnt,
    open_cash_variance_total: Number(alerts.total_impact),
  };
}

/**
 * Lets the Desktop Client check final verification outcomes for its STAGED 900M+ rows.
 */
async function getClientSyncStatus(pool, user, { device_id, session_uuid }) {
  const params = [];
  const conds = [];
  if (session_uuid && isUuid(session_uuid)) {
    params.push(session_uuid);
    conds.push(`s.session_uuid = $${params.length}`);
  } else if (device_id) {
    params.push(device_id);
    conds.push(`s.device_id = $${params.length}`);
  } else {
    throw Object.assign(new Error("device_id أو session_uuid مطلوب"), { statusCode: 400 });
  }

  if (user?.role !== "admin") {
    params.push(Number(user.branch_id));
    conds.push(`s.branch_id = $${params.length}`);
  }

  const rows = (
    await pool.query(
      `SELECT r.id, r.client_uuid, r.local_temp_id, r.offline_ref, r.action_type, r.entity_type,
              r.verification_status, r.live_assigned_id, r.decision_note, r.decided_at,
              s.session_uuid, s.status AS session_status
       FROM offline_sync_requests r
       JOIN offline_sync_sessions s ON s.id = r.session_id
       WHERE ${conds.join(" AND ")}
       ORDER BY r.seq ASC`,
      params,
    )
  ).rows;

  const hasUnresolved = rows.some((r) =>
    ["PENDING_VERIFICATION", "VERIFIED", "NEEDS_OWNER_REVIEW"].includes(r.verification_status),
  );

  return {
    can_cleanup_staged_temp_rows: !hasUnresolved,
    requests: rows,
  };
}

/**
 * Branch-Scoped Shadow Sync & Reverse Catch-Up Delta Endpoint.
 * - Enforces schema_version gate (returns 426 if client is older)
 * - Uses existing live sync_deletions table for tombstones
 * - Strips cost/margin columns and non-branch/admin users on non-admin cashier devices
 * - Bootstrap mode pulls master data + last 45 days of transactional rows
 */
async function getDeltaSync(pool, user, query) {
  const settings = await getOfflineSyncSettings(pool);
  const clientSchema = Number(query.schema_version || 1);
  if (clientSchema < settings.schema_version) {
    throw Object.assign(new Error("Schema version mismatch — desktop update required"), {
      statusCode: 426,
      details: {
        schema_mismatch: true,
        client_schema_version: clientSchema,
        required_schema_version: settings.schema_version,
      },
    });
  }

  const isAdmin = user?.role === "admin";
  const branchId = isAdmin && query.branch_id ? Number(query.branch_id) : Number(user.branch_id);
  const mode = query.mode === "bootstrap" || !query.since ? "bootstrap" : "delta";
  const since = mode === "delta" ? new Date(query.since).toISOString() : null;
  const serverTimeRes = await pool.query(`SELECT NOW() AS server_time`);
  const serverTime = serverTimeRes.rows[0].server_time;

  // Least-privilege product columns (strip secret cost prices for non-admin cashier devices)
  const productCols = isAdmin
    ? `*`
    : `id, name, NULL::numeric AS purchase_price, wholesale_price, retail_price, discount_amount,
       is_active, manufacturer, NULL::numeric AS retail_purchase_price, barcode,
       wholesale_package, retail_package, description, has_wholesale, created_at, updated_at`;

  const clearanceCols = isAdmin
    ? `*`
    : `id, product_id, branch_id, offer_type, promo_price, tiers, bundle_config,
       original_price_snapshot, NULL::numeric AS cost_snapshot, floor_price,
       cash_only, no_extra_discount, no_return, auto_disable_on_zero_stock,
       commission_type, commission_value, initial_stock_qty, starts_at, ends_at,
       is_active, notes, created_by, created_by_name, created_at, updated_at`;

  const userCols = `id, username, password, full_name, role, branch_id, permissions, theme, created_at, updated_at`;

  const data = {};

  if (mode === "bootstrap") {
    const [
      branches,
      warehouses,
      manufacturers,
      products,
      variants,
      clearanceOffers,
      stock,
      customers,
      customerPhones,
      suppliers,
      supplierPhones,
      users,
      appSettings,
      invoices,
      invoiceItems,
      invoiceExtras,
      cashIn,
      cashOut,
      stockMovements,
      stockTransfers,
      stockTransferItems,
    ] = await Promise.all([
      pool.query(`SELECT * FROM branches ORDER BY id`),
      pool.query(`SELECT * FROM warehouses ORDER BY id`),
      pool.query(`SELECT * FROM manufacturers ORDER BY id`),
      pool.query(`SELECT ${productCols} FROM products ORDER BY id`),
      pool.query(`SELECT * FROM product_variants ORDER BY id`),
      pool.query(`SELECT ${clearanceCols} FROM product_clearance_offers ORDER BY id`),
      pool.query(`SELECT * FROM stock`),
      pool.query(`SELECT * FROM customers ORDER BY id`),
      pool.query(`SELECT * FROM customer_phones ORDER BY id`),
      pool.query(`SELECT * FROM suppliers ORDER BY id`),
      pool.query(`SELECT * FROM supplier_phones ORDER BY id`),
      isAdmin
        ? pool.query(`SELECT ${userCols} FROM users ORDER BY id`)
        : pool.query(`SELECT ${userCols} FROM users WHERE branch_id = $1 AND role != 'admin' ORDER BY id`, [branchId]),
      pool.query(`SELECT * FROM app_settings`),
      pool.query(`SELECT * FROM invoices WHERE COALESCE(invoice_date, created_at::date) >= CURRENT_DATE - INTERVAL '45 days' ORDER BY id`),
      pool.query(`SELECT ii.* FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE COALESCE(i.invoice_date, i.created_at::date) >= CURRENT_DATE - INTERVAL '45 days' ORDER BY ii.id`),
      pool.query(`SELECT ie.* FROM invoice_extras ie JOIN invoices i ON i.id = ie.invoice_id WHERE COALESCE(i.invoice_date, i.created_at::date) >= CURRENT_DATE - INTERVAL '45 days' ORDER BY ie.id`),
      pool.query(`SELECT * FROM cash_in WHERE COALESCE(transaction_date, created_at::date) >= CURRENT_DATE - INTERVAL '45 days' ORDER BY id`),
      pool.query(`SELECT * FROM cash_out WHERE COALESCE(transaction_date, created_at::date) >= CURRENT_DATE - INTERVAL '45 days' ORDER BY id`),
      pool.query(`SELECT * FROM stock_movements WHERE created_at >= NOW() - INTERVAL '45 days' ORDER BY id`),
      pool.query(`SELECT * FROM stock_transfers WHERE created_at >= NOW() - INTERVAL '45 days' OR id IN (SELECT transfer_id FROM stock_transfer_items WHERE COALESCE(received, false) = false) ORDER BY id`),
      pool.query(`SELECT * FROM stock_transfer_items WHERE created_at >= NOW() - INTERVAL '45 days' OR COALESCE(received, false) = false ORDER BY id`),
    ]);

    Object.assign(data, {
      branches: branches.rows,
      warehouses: warehouses.rows,
      manufacturers: manufacturers.rows,
      products: products.rows,
      product_variants: variants.rows,
      product_clearance_offers: clearanceOffers.rows,
      stock: stock.rows,
      customers: customers.rows,
      customer_phones: customerPhones.rows,
      suppliers: suppliers.rows,
      supplier_phones: supplierPhones.rows,
      users: users.rows,
      app_settings: appSettings.rows,
      invoices: invoices.rows,
      invoice_items: invoiceItems.rows,
      invoice_extras: invoiceExtras.rows,
      cash_in: cashIn.rows,
      cash_out: cashOut.rows,
      stock_movements: stockMovements.rows,
      stock_transfers: stockTransfers.rows,
      stock_transfer_items: stockTransferItems.rows,
      deletions: [],
    });
  } else {
    const [
      branches,
      manufacturers,
      products,
      variants,
      clearanceOffers,
      stock,
      customers,
      customerPhones,
      suppliers,
      supplierPhones,
      users,
      appSettings,
      invoices,
      invoiceItems,
      invoiceExtras,
      cashIn,
      cashOut,
      stockMovements,
      stockTransfers,
      stockTransferItems,
      deletions,
    ] = await Promise.all([
      pool.query(`SELECT * FROM branches ORDER BY id`),
      pool.query(`SELECT * FROM manufacturers WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT ${productCols} FROM products WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM product_variants WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT ${clearanceCols} FROM product_clearance_offers WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM stock WHERE updated_at > $1`, [since]),
      pool.query(`SELECT * FROM customers WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM customer_phones WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM suppliers WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM supplier_phones WHERE updated_at > $1 ORDER BY id`, [since]),
      isAdmin
        ? pool.query(`SELECT ${userCols} FROM users WHERE updated_at > $1 ORDER BY id`, [since])
        : pool.query(`SELECT ${userCols} FROM users WHERE branch_id = $1 AND role != 'admin' AND updated_at > $2 ORDER BY id`, [branchId, since]),
      pool.query(`SELECT * FROM app_settings WHERE updated_at > $1`, [since]),
      pool.query(`SELECT * FROM invoices WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM invoice_items WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT ie.* FROM invoice_extras ie JOIN invoices i ON i.id = ie.invoice_id WHERE ie.created_at > $1 OR i.updated_at > $1 ORDER BY ie.id`, [since]),
      pool.query(`SELECT * FROM cash_in WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM cash_out WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM stock_movements WHERE updated_at > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM stock_transfers WHERE COALESCE(updated_at, created_at) > $1 ORDER BY id`, [since]),
      pool.query(`SELECT * FROM stock_transfer_items WHERE COALESCE(updated_at, created_at) > $1 ORDER BY id`, [since]),
      pool.query(
        `SELECT table_name, pk_value, deleted_at FROM sync_deletions
         WHERE deleted_at > $1
           AND table_name IN ('invoices','invoice_items','invoice_extras','cash_in','cash_out','customers','customer_phones','suppliers','supplier_phones','products','product_variants','product_clearance_offers','manufacturers','stock','stock_movements','stock_transfers','stock_transfer_items','users')
         ORDER BY deleted_at ASC`,
        [since],
      ),
    ]);

    Object.assign(data, {
      branches: branches.rows,
      manufacturers: manufacturers.rows,
      products: products.rows,
      product_variants: variants.rows,
      product_clearance_offers: clearanceOffers.rows,
      stock: stock.rows,
      customers: customers.rows,
      customer_phones: customerPhones.rows,
      suppliers: suppliers.rows,
      supplier_phones: supplierPhones.rows,
      users: users.rows,
      app_settings: appSettings.rows,
      invoices: invoices.rows,
      invoice_items: invoiceItems.rows,
      invoice_extras: invoiceExtras.rows,
      cash_in: cashIn.rows,
      cash_out: cashOut.rows,
      stock_movements: stockMovements.rows,
      stock_transfers: stockTransfers.rows,
      stock_transfer_items: stockTransferItems.rows,
      deletions: deletions.rows,
    });
  }

  return {
    mode,
    branch_id: branchId,
    scoped_least_privilege: !isAdmin,
    schema_version: settings.schema_version,
    server_time: serverTime,
    since,
    data,
  };
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  isUuid,
  getOfflineSyncSettings,
  updateOfflineSyncSettings,
  stageSession,
  verifySession,
  decideRequests,
  getSessionDetails,
  listSessions,
  getBranchPendingSummary,
  getClientSyncStatus,
  getDeltaSync,
};
