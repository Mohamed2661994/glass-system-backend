/**
 * QuazCode CoWork — Phase 1 Migration: Offline Sync Staging, Verification & Unified Idempotency
 * Applies identically on Server 1 (Primary) and Server 2 (Standby) so binary COPY HA sync stays 100% column-aligned.
 */

const OFFLINE_SYNC_MIGRATION_SQL = `
-- 1. Unified Idempotency, Offline Reference & Sync Review Lock columns
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS client_uuid UUID;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS offline_ref VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS under_sync_review BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_client_uuid
  ON invoices (client_uuid) WHERE client_uuid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_offline_ref
  ON invoices (offline_ref) WHERE offline_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invoices_under_sync_review
  ON invoices (under_sync_review) WHERE under_sync_review = TRUE;

ALTER TABLE cash_in ADD COLUMN IF NOT EXISTS client_uuid UUID;
ALTER TABLE cash_in ADD COLUMN IF NOT EXISTS offline_ref VARCHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_in_client_uuid
  ON cash_in (client_uuid) WHERE client_uuid IS NOT NULL;

ALTER TABLE cash_out ADD COLUMN IF NOT EXISTS client_uuid UUID;
ALTER TABLE cash_out ADD COLUMN IF NOT EXISTS offline_ref VARCHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_out_client_uuid
  ON cash_out (client_uuid) WHERE client_uuid IS NOT NULL;

ALTER TABLE customers ADD COLUMN IF NOT EXISTS client_uuid UUID;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS offline_ref VARCHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_client_uuid
  ON customers (client_uuid) WHERE client_uuid IS NOT NULL;

-- Drop stale HA staging tables so erp-ha-watchdog recreates them with the new column list
DROP TABLE IF EXISTS _sync_stg_inv;
DROP TABLE IF EXISTS _sync_stg_cin;

-- 2. Offline Sync Sessions (Staging Header per Branch Outage)
CREATE TABLE IF NOT EXISTS offline_sync_sessions (
  id SERIAL PRIMARY KEY,
  session_uuid UUID NOT NULL UNIQUE,
  device_id VARCHAR(120) NOT NULL,
  device_name VARCHAR(200),
  branch_id INTEGER NOT NULL,
  offline_started_at TIMESTAMPTZ,
  offline_ended_at TIMESTAMPTZ,
  staged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status VARCHAR(40) NOT NULL DEFAULT 'STAGED',
  total_requests INTEGER NOT NULL DEFAULT 0,
  verified_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  committed_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  total_sales_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  schema_version INTEGER NOT NULL DEFAULT 1,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by INTEGER,
  created_by_name VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_offline_sync_sessions_branch_status
  ON offline_sync_sessions (branch_id, status, staged_at DESC);

-- 3. Offline Sync Requests (Immutable Staged Action Timeline)
CREATE TABLE IF NOT EXISTS offline_sync_requests (
  id SERIAL PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES offline_sync_sessions(id) ON DELETE CASCADE,
  client_uuid UUID NOT NULL UNIQUE,
  device_id VARCHAR(120) NOT NULL,
  branch_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  action_type VARCHAR(50) NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  local_temp_id BIGINT,
  target_live_id INTEGER,
  offline_ref VARCHAR(64),
  base_revision INTEGER,
  action_timestamp TIMESTAMPTZ,
  payload JSONB NOT NULL,
  before_snapshot JSONB,
  dependency_group VARCHAR(120),
  depends_on_uuids JSONB NOT NULL DEFAULT '[]'::jsonb,
  verification_status VARCHAR(40) NOT NULL DEFAULT 'PENDING_VERIFICATION',
  verification_notes JSONB NOT NULL DEFAULT '[]'::jsonb,
  live_assigned_id INTEGER,
  live_result JSONB,
  decided_by INTEGER,
  decided_by_name VARCHAR(200),
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_offline_sync_requests_session_seq
  ON offline_sync_requests (session_id, seq);
CREATE INDEX IF NOT EXISTS idx_offline_sync_requests_branch_status
  ON offline_sync_requests (branch_id, verification_status);
CREATE INDEX IF NOT EXISTS idx_offline_sync_requests_target_live
  ON offline_sync_requests (entity_type, target_live_id) WHERE target_live_id IS NOT NULL;

-- 4. Cash Variance Alerts (Accounting Safeguard when Owner rejects a cash-impacting offline edit/delete)
CREATE TABLE IF NOT EXISTS offline_cash_variance_alerts (
  id SERIAL PRIMARY KEY,
  request_id INTEGER REFERENCES offline_sync_requests(id) ON DELETE SET NULL,
  session_id INTEGER REFERENCES offline_sync_sessions(id) ON DELETE SET NULL,
  branch_id INTEGER NOT NULL,
  invoice_id INTEGER,
  offline_ref VARCHAR(64),
  expected_cash_impact NUMERIC(14,2) NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'OPEN',
  resolved_by INTEGER,
  resolved_by_name VARCHAR(200),
  resolved_at TIMESTAMPTZ,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_offline_cash_variance_branch_status
  ON offline_cash_variance_alerts (branch_id, status);

-- 5. Schema Version Gate Registry
CREATE TABLE IF NOT EXISTS schema_versions (
  version INTEGER PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO schema_versions (version, description)
VALUES (1, 'Phase 1: Offline Sync Staging, Verification Engine, Unified Idempotency & Aggregate Versioning')
ON CONFLICT (version) DO NOTHING;

-- 6. Seed App Settings (Soft Launch: auto_commit_verified_creates = false by default)
INSERT INTO app_settings (key, value, updated_at)
VALUES
  ('auto_commit_verified_creates', 'false', NOW()),
  ('offline_sync_schema_version', '1', NOW())
ON CONFLICT (key) DO NOTHING;

-- 7. Aggregate Root Versioning Trigger: Any cash_in modification on an existing invoice bumps invoices.invoice_revision
CREATE OR REPLACE FUNCTION fn_bump_invoice_revision_from_cash_in()
RETURNS TRIGGER AS $$
DECLARE
  v_invoice_id INTEGER;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_invoice_id := OLD.invoice_id;
  ELSE
    v_invoice_id := NEW.invoice_id;
  END IF;

  IF v_invoice_id IS NOT NULL THEN
    -- Avoid bumping revision during the exact initial creation moment (< 3 seconds old) on INSERT
    IF TG_OP = 'INSERT' THEN
      UPDATE invoices
      SET invoice_revision = COALESCE(invoice_revision, 0) + 1,
          updated_at = NOW()
      WHERE id = v_invoice_id
        AND created_at < NOW() - INTERVAL '3 seconds';
    ELSE
      UPDATE invoices
      SET invoice_revision = COALESCE(invoice_revision, 0) + 1,
          updated_at = NOW()
      WHERE id = v_invoice_id;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_bump_invoice_revision_cash_in ON cash_in;
CREATE TRIGGER trg_bump_invoice_revision_cash_in
AFTER INSERT OR UPDATE OR DELETE ON cash_in
FOR EACH ROW
EXECUTE FUNCTION fn_bump_invoice_revision_from_cash_in();
`;

async function runOfflineSyncMigration(pool) {
  await pool.query(OFFLINE_SYNC_MIGRATION_SQL);
  return { ok: true, schema_version: 1 };
}

module.exports = {
  OFFLINE_SYNC_MIGRATION_SQL,
  runOfflineSyncMigration,
};

if (require.main === module) {
  const pool = require("../db");
  runOfflineSyncMigration(pool)
    .then((res) => {
      console.log("✅ Offline Sync Phase 1 Migration applied:", res);
      process.exit(0);
    })
    .catch((err) => {
      console.error("❌ Offline Sync Phase 1 Migration failed:", err);
      process.exit(1);
    });
}
