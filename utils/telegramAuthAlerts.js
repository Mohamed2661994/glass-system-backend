const https = require("https");
const path = require("path");
const dotenv = require("dotenv");

const FAILED_WINDOW_MS = 15 * 60 * 1000;
const failedByIp = new Map();

function ensureTelegramEnv() {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    dotenv.config({ path: "/app/.env" });
  }
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    dotenv.config({ path: path.resolve(__dirname, "../.env") });
  }
}

function getTelegramConfig() {
  ensureTelegramEnv();
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const rawChats = String(process.env.TELEGRAM_ADMIN_CHAT_ID || "1403727915");
  const chatIds = Array.from(
    new Set(
      rawChats
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean),
    ),
  );
  return { token, chatIds };
}

function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatCairoTimestamp(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const map = {};
    for (const p of parts) {
      map[p.type] = p.value;
    }
    return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`;
  } catch {
    return date.toISOString().replace("T", " ").slice(0, 19);
  }
}

function formatBranchLabel(branchId) {
  const b = Number(branchId);
  if (b === 1) return "المعرض (قطاعي)";
  if (b === 2) return "المخزن (جملة)";
  if (b > 0) return `فرع #${b}`;
  return "غير محدد";
}

function recordFailedIp(ip) {
  const key = String(ip || "unknown").trim() || "unknown";
  const now = Date.now();
  const cutoff = now - FAILED_WINDOW_MS;

  for (const [existingKey, timestamps] of failedByIp.entries()) {
    const filtered = timestamps.filter((ts) => ts >= cutoff);
    if (filtered.length === 0) failedByIp.delete(existingKey);
    else failedByIp.set(existingKey, filtered);
  }

  const list = failedByIp.get(key) || [];
  list.push(now);
  failedByIp.set(key, list);
  return list.length;
}

function sendTelegramHtml(token, chatId, html) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });

    const req = https.request(
      {
        hostname: "api.telegram.org",
        port: 443,
        path: `/bot${token}/sendMessage`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: 8000,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            resolve({
              ok: Boolean(parsed.ok),
              error: parsed.ok ? undefined : parsed.description || `HTTP ${res.statusCode}`,
            });
          } catch (e) {
            resolve({ ok: false, error: e.message });
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "Telegram request timed out" });
    });

    req.on("error", (err) => {
      resolve({ ok: false, error: err.message });
    });

    req.write(payload);
    req.end();
  });
}

async function sendTelegramAlertHtml(html) {
  try {
    const { token, chatIds } = getTelegramConfig();
    if (!token) {
      return { ok: false, sent: 0, error: "TELEGRAM_BOT_TOKEN not configured" };
    }
    if (!chatIds.length) {
      return { ok: false, sent: 0, error: "No TELEGRAM_ADMIN_CHAT_ID configured" };
    }

    let sent = 0;
    let lastError;
    for (const chatId of chatIds) {
      const res = await sendTelegramHtml(token, chatId, html);
      if (res.ok) sent += 1;
      else lastError = res.error;
    }

    return {
      ok: sent > 0,
      sent,
      ...(lastError ? { error: lastError } : {}),
    };
  } catch (err) {
    return { ok: false, sent: 0, error: err.message };
  }
}

async function notifyAuthEvent({
  action,
  username,
  userId,
  fullName,
  role,
  branchId,
  ip,
  device,
  reason,
}) {
  try {
    const deviceText =
      typeof device === "string"
        ? device
        : device?.formatted || "غير معروف";
    const ipText = String(ip || "غير معروف").trim() || "غير معروف";
    const tsText = formatCairoTimestamp(new Date());
    const roleLabel = role === "admin" ? "مدير (Admin)" : role ? "مستخدم (User)" : "غير محدد";
    const userDisplay = [
      escapeHtml(username || "غير معروف"),
      fullName ? `(${escapeHtml(fullName)})` : "",
      Number(userId) > 0 ? `<code>#${Number(userId)}</code>` : "(غير مسجل)",
    ]
      .filter(Boolean)
      .join(" ");

    let lines;
    if (action === "failed_login") {
      const recentCount = recordFailedIp(ipText);
      lines = [
        "🚨 <b>محاولة دخول فاشلة!</b>",
        `👤 <b>الاسم المُدخل:</b> ${userDisplay}`,
        `❌ <b>السبب:</b> ${escapeHtml(reason || "بيانات دخول غير صحيحة")}`,
        `💻 <b>الجهاز:</b> ${escapeHtml(deviceText)}`,
        `🌐 <b>عنوان IP:</b> <code>${escapeHtml(ipText)}</code>`,
        `🕒 <b>التوقيت:</b> <code>${escapeHtml(tsText)}</code>`,
      ];
      if (recentCount >= 2) {
        lines.push(
          `⚠️ <b>تنبيه تكرار:</b> ${recentCount} محاولات فاشلة من نفس الـ IP خلال آخر 15 دقيقة!`,
        );
      }
    } else if (action === "logout") {
      lines = [
        "⚪ <b>تسجيل خروج</b>",
        `👤 <b>المستخدم:</b> ${userDisplay}`,
        `🛡 <b>الصلاحية:</b> ${escapeHtml(roleLabel)}`,
        `🏬 <b>الفرع:</b> ${escapeHtml(formatBranchLabel(branchId))}`,
        `💻 <b>الجهاز:</b> ${escapeHtml(deviceText)}`,
        `🌐 <b>عنوان IP:</b> <code>${escapeHtml(ipText)}</code>`,
        `🕒 <b>التوقيت:</b> <code>${escapeHtml(tsText)}</code>`,
      ];
    } else {
      lines = [
        "🟢 <b>تسجيل دخول ناجح</b>",
        `👤 <b>المستخدم:</b> ${userDisplay}`,
        `🛡 <b>الصلاحية:</b> ${escapeHtml(roleLabel)}`,
        `🏬 <b>الفرع:</b> ${escapeHtml(formatBranchLabel(branchId))}`,
        `💻 <b>الجهاز:</b> ${escapeHtml(deviceText)}`,
        `🌐 <b>عنوان IP:</b> <code>${escapeHtml(ipText)}</code>`,
        `🕒 <b>التوقيت:</b> <code>${escapeHtml(tsText)}</code>`,
      ];
    }

    const res = await sendTelegramAlertHtml(lines.join("\n"));
    if (!res.ok && res.error && res.error !== "TELEGRAM_BOT_TOKEN not configured") {
      console.error("[Telegram Auth Alert] Failed:", res.error);
    }
  } catch (err) {
    console.error("[Telegram Auth Alert] Unexpected error:", err.message);
  }
}

module.exports = {
  sendTelegramAlertHtml,
  notifyAuthEvent,
};
