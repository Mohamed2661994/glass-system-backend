const express = require("express");
const router = express.Router();
const ctrl = require("./offlineSync.controller");

// Settings (auto_commit_verified_creates + schema_version)
router.get("/settings", ctrl.getSettings);
router.put("/settings", ctrl.updateSettings);

// Staging & Verification Engine (Auto-Push + Dry-Run Verification + Owner Decision)
router.post("/stage", ctrl.stageSession);
router.post("/verify", ctrl.verifySession);
router.post("/sessions/:sessionId/verify", ctrl.verifySession);
router.post("/decide", ctrl.decideRequests);

// Owner Cockpit & Branch Monitoring
router.get("/sessions", ctrl.listSessions);
router.get("/sessions/:sessionId", ctrl.getSessionDetails);
router.get("/branch-pending-summary", ctrl.getBranchPendingSummary);
router.get("/client-status", ctrl.getClientStatus);

// Cash Variance Alerts (Accounting Safeguard)
router.get("/variance-alerts", ctrl.listCashVarianceAlerts);
router.post("/variance-alerts/:alertId/resolve", ctrl.resolveCashVarianceAlert);

// Branch-Scoped Shadow Sync & Reverse Catch-Up Delta
router.get("/delta", ctrl.getDelta);

module.exports = router;
