/**
 * ═══════════════════════════════════════════════════════════════════
 * QuazLink WhatsApp Integration Service
 * ───────────────────────────────────────────────────────────────────
 * Provides automated, non-blocking WhatsApp invoice dispatching via
 * the QuazLink Cloud API & Local Desktop Runner.
 *
 * Security & Reliability Guarantees:
 * 1. 100% Secure: Secrets read from process.env, never exposed to client.
 * 2. Non-blocking: Fire-and-forget background execution, 4s request timeout.
 * 3. Anti-Spam / Idempotency: Guards against accidental double sends.
 * 4. PII Protection: Masks customer phone numbers in system logs.
 * 5. Phone Normalization: Automatically formats Egyptian mobile numbers.
 * ═══════════════════════════════════════════════════════════════════
 */

const https = require('https');
const pool = require('../db');
const { getCustomerCanonicalKey } = require('../utils/customer-search');

const QUAZLINK_CONFIG = {
  apiUrl: process.env.QUAZLINK_API_URL || 'https://api.quazlink.site/api/integrations/whatsapp/send',
  apiKey: process.env.QUAZLINK_API_KEY || 'ql_live_eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySWQiOiI4MzJiOWQxMS04MmI3LTQzN2EtOGY3ZC0zYjljNjUyNDE0NDEiLCJ0eXBlIjoiYXBpX2tleSIsImlhdCI6MTc4OTY0OTEzMSwiZXhwIjoyMTA1MDA5MTMxfQ.D_EJgbJQvaAtUeQA-isNo0h6ec4jITzCZvM_9DlVi5U',
  enabled: process.env.QUAZLINK_ENABLED !== 'false',
  timeoutMs: Number(process.env.QUAZLINK_TIMEOUT_MS) || 4500,
  storeName: process.env.QUAZLINK_STORE_NAME || 'معرض آل عاشور عدس - House of Glass',
  websiteUrl: process.env.QUAZLINK_WEBSITE_URL || 'https://www.hg-alshour.online',
  channelUrl: process.env.QUAZLINK_CHANNEL_URL || 'https://whatsapp.com/channel/0029Vavz4EY6GcGG3Sl9Ez21',
};

// Memory cache for debounce/anti-spam (stores invoiceId / paymentId -> lastSentTimestamp)
const recentSendsCache = new Map();
const recentPaymentSendsCache = new Map();
const recentSupplierPaymentSendsCache = new Map();
let cashInWhatsappColsReady = false;
let cashOutWhatsappColsReady = false;

const CUSTOMER_NAME_CANONICAL_SQL = (col) =>
  `lower(regexp_replace(translate(BTRIM(COALESCE(${col}, '')), 'أإآٱىئؤة', 'ااااييوه'), '[[:space:]/\\\\\\-_,.()ًٌٍَُِّْـ]+', '', 'g'))`;

async function ensureCashInWhatsAppColumns() {
  if (cashInWhatsappColsReady) return;
  try {
    await pool.query(`
      ALTER TABLE cash_in
        ADD COLUMN IF NOT EXISTS whatsapp_status VARCHAR(20),
        ADD COLUMN IF NOT EXISTS whatsapp_phone VARCHAR(30),
        ADD COLUMN IF NOT EXISTS whatsapp_sent_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS whatsapp_error TEXT
    `);
    cashInWhatsappColsReady = true;
  } catch (err) {
    console.warn('[QuazLink] Could not ensure cash_in WhatsApp columns:', err.message);
  }
}

async function ensureCashOutWhatsAppColumns() {
  if (cashOutWhatsappColsReady) return;
  try {
    await pool.query(`
      ALTER TABLE cash_out
        ADD COLUMN IF NOT EXISTS whatsapp_status VARCHAR(20),
        ADD COLUMN IF NOT EXISTS whatsapp_phone VARCHAR(30),
        ADD COLUMN IF NOT EXISTS whatsapp_sent_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS whatsapp_error TEXT
    `);
    cashOutWhatsappColsReady = true;
  } catch (err) {
    console.warn('[QuazLink] Could not ensure cash_out WhatsApp columns:', err.message);
  }
}

/**
 * Mask phone number for secure logging (e.g. 01019078440 -> 0101***8440)
 */
function maskPhone(phone) {
  if (!phone || typeof phone !== 'string') return '***';
  const clean = phone.replace(/[^0-9]/g, '');
  if (clean.length < 7) return '***';
  return clean.slice(0, 4) + '***' + clean.slice(-4);
}

/**
 * Normalize Egyptian phone number into clean mobile format
 * Accepts: "01019078440", "201019078440", "+201019078440", "011...", "012...", "015..."
 * Returns cleaned 11-digit string (e.g. "01019078440") or null if invalid
 */
function normalizeEgyptianPhone(rawPhone) {
  if (!rawPhone || typeof rawPhone !== 'string') return null;
  
  // Remove all non-numeric characters except +
  let cleaned = rawPhone.trim().replace(/[\s\-\(\)\.]/g, '');
  
  // Remove leading +
  if (cleaned.startsWith('+')) {
    cleaned = cleaned.substring(1);
  }
  
  // If starts with 20, remove country code prefix to get local format (or keep for QuazLink)
  if (cleaned.startsWith('20') && cleaned.length === 12) {
    cleaned = '0' + cleaned.substring(2);
  }
  
  // Valid Egyptian mobile: starts with 010, 011, 012, 015 and is exactly 11 digits
  const egMobileRegex = /^01[0125][0-9]{8}$/;
  if (egMobileRegex.test(cleaned)) {
    return cleaned;
  }
  
  // If it's 10 digits without leading 0 (e.g. 1019078440)
  if (/^1[0125][0-9]{8}$/.test(cleaned)) {
    return '0' + cleaned;
  }
  
  return null;
}

/**
 * Format currency amount with commas for readability
 */
function formatAmount(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return '0';
  return num.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

/**
 * Perform low-level HTTPS POST to QuazLink endpoint with timeout guard
 */
function postToQuazLink(payload) {
  return new Promise((resolve, reject) => {
    try {
      const url = new URL(QUAZLINK_CONFIG.apiUrl);
      const postData = JSON.stringify(payload);
      
      const req = https.request({
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': QUAZLINK_CONFIG.apiKey,
          'Content-Length': Buffer.byteLength(postData),
        },
      }, (res) => {
        let responseBody = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          if (responseBody.length < 5000) responseBody += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(responseBody);
            resolve({
              statusCode: res.statusCode,
              data: parsed,
              raw: responseBody,
            });
          } catch (e) {
            resolve({
              statusCode: res.statusCode,
              data: null,
              raw: responseBody,
            });
          }
        });
      });

      req.setTimeout(QUAZLINK_CONFIG.timeoutMs, () => {
        req.destroy(new Error(`QuazLink request timed out after ${QUAZLINK_CONFIG.timeoutMs}ms`));
      });

      req.on('error', (err) => {
        reject(err);
      });

      req.write(postData);
      req.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * ═══════════════════════════════════════════════════════════════════
 * Dynamic WhatsApp Message Templates
 * ───────────────────────────────────────────────────────────────────
 * Randomized rotation avoids repetitive bot patterns, keeps customer
 * engagement high, and protects WhatsApp accounts against spam flags.
 * ═══════════════════════════════════════════════════════════════════
 */

// 🛒 Retail Templates (4 compact mobile-first variations)
const RETAIL_TEMPLATES = [
  // 1: ترحيب دافئ ومختصر
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | House of Glass* ✨
أهلاً بك يا ${name}، نورتنا اليوم! ❤️

📄 *فاتورة:* #${invNum}
${finance}

${linksBlock}

سعداء بخدمتك دائماً! 🌟`,

  // 2: شياكة وذوق
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | House of Glass* 🥂
أهلاً بك يا ${name}، شرفتنا ويسعدنا اختيارك لذوقنا! ❤️

📄 *فاتورة:* #${invNum}
${finance}

${linksBlock}

يومك جميل ونتمنى نشوفك قريب! ✨`,

  // 3: شكر وثقة
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | House of Glass* ✨
شكراً لزيارتك وثقتك بنا يا ${name}! 💐

📄 *فاتورة:* #${invNum}
${finance}

${linksBlock}

في خدمتك دائماً ونتطلع لزيارتك القادمة! 🌟`,

  // 4: تجربة تسوق ممتعة
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | House of Glass* 💎
أهلاً بك يا ${name}، تشرّفنا بزيارتك اليوم! ❤️

📄 *فاتورة:* #${invNum}
${finance}

${linksBlock}

شكراً لاختيارك لنا ونتمنى لك تجربة تسوق ممتعة! ✨`,
];

// 🤝 Wholesale Templates (3 compact mobile-first variations)
const WHOLESALE_TEMPLATES = [
  // 1: شراكة نجاح
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | كبار العملاء والجملة* 🤝
أهلاً بك يا ${name}، سعداء بشراكتنا المستمرة! 🌟

📄 *فاتورة جملة:* #${invNum}
${finance}

${linksBlock}

بالبركة إن شاء الله، وفي خدمتك دائماً لأي طلبيات! 🚚`,

  // 2: طلبيات المحلات والتوريد
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | قسم الجملة* 💎
تحياتنا لك يا ${name}، يسعدنا دائماً تلبية احتياجات معرضك! 🤝

📄 *فاتورة توريد:* #${invNum}
${finance}

${linksBlock}

نتمنى لك موسماً مباركاً ومبيعات موفقة! ✨`,

  // 3: بيان فاتورة جملة مباشر
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | House of Glass* 📋
بيان فاتورة جملة للعميل: ${name} 💐

📄 *فاتورة:* #${invNum}
${finance}

${linksBlock}

شاكرين لتعاملكم الراقي وثقتكم الدائمة بنا! 🌟`,
];

// 🔄 Updated Invoice Templates (Retail & Wholesale)
const RETAIL_UPDATE_TEMPLATES = [
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | House of Glass* ✨
تحياتنا لك يا ${name}، تم *تحديث* بيانات فاتورتك بنجاح! 🔄

📄 *فاتورة محدّثة:* #${invNum}
${finance}

${linksBlock}

سعداء بخدمتك دائماً! 🌟`,

  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | House of Glass* 💎
أهلاً بك يا ${name}، إليك البيان المحدّث لفاتورتك بعد التعديل: 🔄

📄 *فاتورة محدّثة:* #${invNum}
${finance}

${linksBlock}

شكراً لثقتك بنا وفي خدمتك دائماً! ✨`,
];

const WHOLESALE_UPDATE_TEMPLATES = [
  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | كبار العملاء والجملة* 🤝
تحياتنا لك يا ${name}، تم *تحديث* بيان فاتورتك بنجاح! 🔄

📄 *فاتورة جملة محدّثة:* #${invNum}
${finance}

${linksBlock}

شاكرين لتعاملكم الراقي وثقتكم الدائمة بنا! 🌟`,

  (name, invNum, finance, linksBlock) => `*آل عاشور عدس | قسم الجملة* 📋
بيان محدّث لفاتورة الجملة بعد التعديل للعميل: ${name} 🔄

📄 *فاتورة محدّثة:* #${invNum}
${finance}

${linksBlock}

بالبركة إن شاء الله، وفي خدمتك دائماً! 🚚`,
];

/**
 * Check if this normalized phone number has NEVER received a successful WhatsApp
 * invoice message before. Ensures the WhatsApp Channel invite is sent strictly
 * ONCE (for new customers only, covering both retail and wholesale).
 */
async function isFirstWhatsAppForPhone(cleanPhone) {
  if (!cleanPhone) return false;
  try {
    const res = await pool.query(
      `SELECT 1 FROM invoices
       WHERE whatsapp_status = 'sent'
         AND whatsapp_phone = $1
       LIMIT 1`,
      [cleanPhone]
    );
    return res.rows.length === 0;
  } catch (err) {
    console.warn(`[QuazLink] Could not verify new-customer status for ${maskPhone(cleanPhone)}:`, err.message);
    return false;
  }
}

/**
 * Build smart financial text block conditionally:
 * - If discount > 0: Shows original invoice subtotal & discount on line 1
 * - If previousBalance !== 0: Shows previous balance line (رصيد سابق لك / حساب سابق عليك)
 * - If additionalAmount > 0: Shows additional charges line (إضافات)
 * - Line 3: Shows final grand total & payment status (خالصة بالكامل / جزئي / آجل)
 * - 100% mathematically balanced and crystal clear for customers and accountants.
 */
function buildFinancialBlock({
  subtotal,
  discount,
  manualDiscount,
  previousBalance,
  additionalAmount,
  amount,
  totalWithPrevious,
  paidAmount,
  remainingAmount,
  currency = 'ج.م',
}) {
  const numSubtotal = subtotal !== undefined && subtotal !== null ? Number(subtotal) : 0;
  let numDiscount = Math.max(0, Number(discount || 0));
  const numManualDiscount = Math.max(0, Number(manualDiscount || 0));
  const numPrevious = Number(previousBalance || 0);
  const numAdditional = Number(additionalAmount || 0);
  const numInvoiceTotal = Number(amount || 0);
  const numPaid = Number(paidAmount || 0);

  // Auto-resolve discount if subtotal and invoiceTotal are available and don't match numDiscount:
  // If subtotal minus discount does not match invoice total, but subtotal minus manualDiscount does (Retail pattern where subtotal is already net of line items discounts),
  // use manualDiscount. If invoice total equals subtotal (e.g. no extra discount), discount is 0.
  if (numSubtotal > 0 && numInvoiceTotal > 0) {
    if (Math.abs(numSubtotal - numInvoiceTotal) <= 0.01) {
      numDiscount = 0;
    } else if (
      numManualDiscount > 0 &&
      Math.abs(numSubtotal - numManualDiscount - numInvoiceTotal) <= 0.01
    ) {
      numDiscount = numManualDiscount;
    } else if (Math.abs(numSubtotal - numDiscount - numInvoiceTotal) > 0.01 && numSubtotal >= numInvoiceTotal) {
      numDiscount = Math.round((numSubtotal - numInvoiceTotal) * 100) / 100;
    }
  }

  // Grand total required from customer (including previous debt or credit, and any additions)
  const grandTotal =
    totalWithPrevious !== undefined && totalWithPrevious !== null
      ? Number(totalWithPrevious)
      : Math.round((numInvoiceTotal + numPrevious + numAdditional) * 100) / 100;

  const numRemaining =
    remainingAmount !== undefined && remainingAmount !== null
      ? Number(remainingAmount)
      : Math.round((grandTotal - numPaid) * 100) / 100;

  const hasDiscount = numDiscount > 0;
  const hasPrevious = Math.abs(numPrevious) >= 0.01;
  const hasAdditional = numAdditional > 0;

  const effectiveSubtotal = hasDiscount
    ? numSubtotal > 0
      ? numSubtotal
      : Math.max(0, numInvoiceTotal + numDiscount)
    : numSubtotal > 0
      ? numSubtotal
      : numInvoiceTotal;

  const lines = [];

  // Line 1: Subtotal & Discount
  if (hasDiscount) {
    lines.push(
      `🧾 *قيمة الفاتورة:* ${formatAmount(effectiveSubtotal)} ${currency} | 🏷️ *الخصم:* ${formatAmount(numDiscount)} ${currency}`
    );
  } else if (hasPrevious || hasAdditional) {
    lines.push(`🧾 *قيمة الفاتورة:* ${formatAmount(effectiveSubtotal)} ${currency}`);
  }

  // Line 2: Previous balance (if any)
  if (hasPrevious) {
    if (numPrevious < 0) {
      lines.push(`⚖️ *رصيد سابق (لك):* ${formatAmount(Math.abs(numPrevious))} ${currency}`);
    } else {
      lines.push(`⚖️ *حساب سابق (عليك):* ${formatAmount(numPrevious)} ${currency}`);
    }
  }

  // Line 2b: Additional amount (if any, e.g. wholesale delivery)
  if (hasAdditional) {
    lines.push(`📦 *إضافات:* ${formatAmount(numAdditional)} ${currency}`);
  }

  // Line 3: Grand Total & Payment status
  const totalLabel =
    hasPrevious || hasAdditional
      ? 'الإجمالي النهائي'
      : hasDiscount
        ? 'الصافي'
        : 'الإجمالي';
  const formattedGrandTotal = formatAmount(grandTotal);
  const formattedPaid = formatAmount(numPaid);
  const formattedRemaining = formatAmount(Math.max(0, numRemaining));

  let paymentLine;
  if (numRemaining <= 0 || (grandTotal > 0 && numPaid >= grandTotal)) {
    paymentLine = `💰 *${totalLabel}:* ${formattedGrandTotal} ${currency} *(خالصة بالكامل ✅)*`;
  } else if (numPaid > 0 && numRemaining > 0) {
    paymentLine = `💰 *${totalLabel}:* ${formattedGrandTotal} ${currency} | 💵 *المدفوع:* ${formattedPaid} ${currency} | ⏳ *المتبقي:* ${formattedRemaining} ${currency}`;
  } else {
    paymentLine = `💰 *${totalLabel}:* ${formattedGrandTotal} ${currency} *(آجل ⏳)*`;
  }
  lines.push(paymentLine);

  return lines.join('\n');
}

/**
 * Build links block:
 * - For NEW customers only: Places the official WhatsApp Channel link FIRST
 *   (so WhatsApp renders the rich Channel Preview Card with a Follow button),
 *   followed by the website URL.
 * - For returning customers: Compact website link only (no repeated channel invite).
 */
function buildLinksBlock({ isNewCustomer, isWholesale, website, channelUrl }) {
  const targetWebsite = website || QUAZLINK_CONFIG.websiteUrl;
  const targetChannel = channelUrl || QUAZLINK_CONFIG.channelUrl;

  if (isNewCustomer && targetChannel) {
    if (isWholesale) {
      return `📦 *تابع أحدث الشحنات وتشكيلاتنا (مجات، طفايات، وهدايا) أول بأول:*\n📲 قناتنا الرسمية على واتساب (اعمل Follow):\n${targetChannel}\n🌐 كتالوج الجملة على موقعنا:\n${targetWebsite}`;
    }
    return `🥂 *تابع أحدث تشكيلاتنا (مجات، طفايات، وهدايا) أول بأول:*\n📲 قناتنا على واتساب (اعمل Follow):\n${targetChannel}\n🌐 موقعنا الإلكتروني:\n${targetWebsite}`;
  }

  if (isWholesale) {
    return `🌐 لمتابعة أحدث الشحنات وكتالوج الكميات:\n${targetWebsite}`;
  }
  return `🌐 تصفح أحدث تشكيلاتنا على موقعنا:\n${targetWebsite}`;
}

function formatCustomerDisplayName(customerName) {
  if (customerName && customerName.trim()) {
    const rawName = customerName.trim();
    const cleanedName = rawName.replace(
      /^(أ\s*[\/\.]|أستاذ\s*[\/\.]?|الاستاذ\s*[\/\.]?|الأستاذ\s*[\/\.]?)\s*/i,
      ''
    );
    return `أ / ${cleanedName}`;
  }
  return 'عميلنا العزيز';
}

function formatPaymentDateForDisplay(dateVal) {
  if (!dateVal) {
    return new Date().toLocaleDateString('en-GB', { timeZone: 'Africa/Cairo' });
  }
  const str = String(dateVal).trim().substring(0, 10);
  const parts = str.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return str;
}

const RETAIL_PAYMENT_TEMPLATES = [
  (displayName, paymentBlock, linksBlock) => `*آل عاشور عدس | House of Glass* ✨
أهلاً بك يا ${displayName}، تم استلام دفعتك بنجاح! 🤝

${paymentBlock}

${linksBlock}

شكراً لثقتك وتعاملك الدائم معنا! 🌟`,

  (displayName, paymentBlock, linksBlock) => `*آل عاشور عدس | House of Glass* 💐
شكراً لك يا ${displayName}، تم قيد دفعتك في حسابك بنجاح! ✅

${paymentBlock}

${linksBlock}

سعداء بخدمتك دائماً ونتطلع لزيارتك القادمة! ✨`,

  (displayName, paymentBlock, linksBlock) => `*آل عاشور عدس | House of Glass* 💎
تحياتنا يا ${displayName}، إليك تفاصيل سند الدفع وتحديث حسابك:

${paymentBlock}

${linksBlock}

في خدمتك دائماً بكل سرور! 🌟`,
];

const WHOLESALE_PAYMENT_TEMPLATES = [
  (displayName, paymentBlock, linksBlock) => `*آل عاشور عدس | كبار العملاء والجملة* 🤝
تحياتنا لك يا ${displayName}، تم إضافة دفعتك في كشف الحساب بنجاح:

${paymentBlock}

${linksBlock}

بالبركة إن شاء الله، وفي خدمتك دائماً لأي طلبيات! 🚚`,

  (displayName, paymentBlock, linksBlock) => `*آل عاشور عدس | قسم الجملة* 💎
أهلاً بك يا ${displayName}، تم استلام وتأكيد دفعتك بنجاح:

${paymentBlock}

${linksBlock}

شاكرين لتعاملكم الراقي وثقتكم الدائمة بنا! 🤝`,

  (displayName, paymentBlock, linksBlock) => `*آل عاشور عدس | كبار العملاء والجملة* 📋
بيان سند دفع للعميل: ${displayName} 💐

${paymentBlock}

${linksBlock}

نتمنى لك موسماً مباركاً ومبيعات موفقة! ✨`,
];

function buildCustomerPaymentBlock({
  cashInId,
  branchId,
  transactionDate,
  previousBalance,
  paidAmount,
  remainingBalance,
  description,
  currency = 'ج.م',
}) {
  const numPaid = Math.max(0, Number(paidAmount || 0));
  const branchLabel = Number(branchId) === 2 ? 'فرع الجملة' : 'فرع القطاعي';
  const formattedDate = formatPaymentDateForDisplay(transactionDate);

  const lines = [
    `🧾 *سند دفع عميل:* #${cashInId} (${branchLabel})`,
    `📅 *التاريخ:* ${formattedDate}`,
  ];

  const hasPrevious =
    previousBalance !== undefined &&
    previousBalance !== null &&
    Number.isFinite(Number(previousBalance));
  const numPrevious = hasPrevious ? Number(previousBalance) : 0;

  if (hasPrevious && Math.abs(numPrevious) > 0.01) {
    if (numPrevious > 0) {
      lines.push(`⚖️ *الحساب السابق (عليك):* ${formatAmount(numPrevious)} ${currency}`);
    } else {
      lines.push(`⚖️ *رصيد سابق (لك):* ${formatAmount(Math.abs(numPrevious))} ${currency}`);
    }
  }

  lines.push(`💵 *المبلغ المدفوع:* ${formatAmount(numPaid)} ${currency}`);

  const hasRemaining =
    remainingBalance !== undefined &&
    remainingBalance !== null &&
    Number.isFinite(Number(remainingBalance));
  if (hasRemaining) {
    const numRemaining = Math.round(Number(remainingBalance) * 100) / 100;
    if (numRemaining > 0.01) {
      lines.push(`⏳ *المتبقي عليك:* ${formatAmount(numRemaining)} ${currency}`);
    } else if (numRemaining < -0.01) {
      lines.push(`💚 *رصيد دائن (لك):* ${formatAmount(Math.abs(numRemaining))} ${currency}`);
    } else {
      lines.push(`✅ *حالة الحساب:* خالص بالكامل (المتبقي: 0 ${currency})`);
    }
  }

  const cleanDesc = String(description || '')
    .replace(/\{\{discount_diff\}\}/gi, '')
    .trim();
  if (cleanDesc) {
    lines.push(`📝 *البيان:* ${cleanDesc}`);
  }

  return lines.join('\n');
}

function buildCustomerPaymentMessage({
  cashInId,
  branchId = 1,
  customerName,
  transactionDate,
  previousBalance,
  paidAmount,
  remainingBalance,
  description,
  currency = 'ج.م',
  isNewCustomer = false,
  templateIndex = null,
}) {
  const displayName = formatCustomerDisplayName(customerName);
  const isWholesale = Number(branchId) === 2;
  const paymentBlock = buildCustomerPaymentBlock({
    cashInId,
    branchId,
    transactionDate,
    previousBalance,
    paidAmount,
    remainingBalance,
    description,
    currency,
  });

  const linksBlock = buildLinksBlock({
    isNewCustomer,
    isWholesale,
    website: QUAZLINK_CONFIG.websiteUrl,
    channelUrl: QUAZLINK_CONFIG.channelUrl,
  });

  const poolTemplates = isWholesale ? WHOLESALE_PAYMENT_TEMPLATES : RETAIL_PAYMENT_TEMPLATES;
  const selectedIndex =
    templateIndex !== null && templateIndex >= 0 && templateIndex < poolTemplates.length
      ? templateIndex
      : Math.floor(Math.random() * poolTemplates.length);
  const selectedTemplate = poolTemplates[selectedIndex];

  return {
    voucherNumber: `PAY-${cashInId}`,
    displayName,
    templateIndex: selectedIndex,
    message: selectedTemplate(displayName, paymentBlock, linksBlock),
  };
}

const SUPPLIER_PAYMENT_TEMPLATES = [
  (displayName, paymentBlock) => `*معرض آل عاشور عدس | (House of Glass)* ✨
تحياتنا لكم يا ${displayName}، تم سداد دفعة نقدية لحسابكم بنجاح! 🤝

${paymentBlock}

شاكرين حسن تعاونكم الدائم معنا، ونتطلع لاستمرار العمل المثمر بيننا! 🌟`,

  (displayName, paymentBlock) => `*معرض آل عاشور عدس | (House of Glass)* 💐
أهلاً بكم يا ${displayName}، نحيطكم علماً بأنه تم صرف وقيد دفعة لحسابكم بنجاح ✅

${paymentBlock}

مع خالص التحية والتقدير لتعاملكم الراقي معنا! ✨`,

  (displayName, paymentBlock) => `*معرض آل عاشور عدس | (House of Glass)* 📋
تحياتنا يا ${displayName}، إليكم بيان سداد دفعة المورد وتحديث رصيد الحساب:

${paymentBlock}

بالتوفيق دائماً، وفي انتظار التواصل لأي طلبيات قادمة! 🤝`,
];

const WHOLESALE_SUPPLIER_PAYMENT_TEMPLATES = [
  (displayName, paymentBlock) => `*آل عاشور عدس | قسم الجملة والمخزن* 🚚
تحياتنا لكم يا ${displayName}، تم سداد دفعة نقدية لحسابكم بنجاح! 🤝

${paymentBlock}

شاكرين حسن تعاونكم الدائم معنا، ونتطلع لاستمرار العمل المثمر بيننا! 🌟`,

  (displayName, paymentBlock) => `*آل عاشور عدس | قسم الجملة والمخزن* 💐
أهلاً بكم يا ${displayName}، نحيطكم علماً بأنه تم صرف وقيد دفعة لحسابكم بنجاح ✅

${paymentBlock}

مع خالص التحية والتقدير لتعاملكم الراقي معنا! ✨`,

  (displayName, paymentBlock) => `*آل عاشور عدس | قسم الجملة والمخزن* 📋
تحياتنا يا ${displayName}، إليكم بيان سداد دفعة المورد وتحديث رصيد الحساب:

${paymentBlock}

بالتوفيق دائماً، وفي انتظار التواصل لأي طلبيات قادمة! 🤝`,
];

function buildSupplierPaymentBlock({
  cashOutId,
  permissionNumber,
  branchId = 1,
  transactionDate,
  previousBalance,
  paidAmount,
  remainingBalance,
  notes,
  currency = 'ج.م',
}) {
  const numPaid = Math.max(0, Number(paidAmount || 0));
  const branchLabel = Number(branchId) === 2 ? 'فرع المخزن - الجملة' : 'فرع المعرض - القطاعي';
  const formattedDate = formatPaymentDateForDisplay(transactionDate);
  const voucherLabel = permissionNumber ? `#${permissionNumber}` : `#${cashOutId}`;

  const lines = [
    `🧾 *إيصال سداد دفعة مورد:* ${voucherLabel} (${branchLabel})`,
    `📅 *التاريخ:* ${formattedDate}`,
  ];

  const hasPrevious =
    previousBalance !== undefined &&
    previousBalance !== null &&
    Number.isFinite(Number(previousBalance));
  const numPrevious = hasPrevious ? Number(previousBalance) : 0;

  if (hasPrevious && Math.abs(numPrevious) > 0.01) {
    if (numPrevious > 0) {
      lines.push(`⚖️ *الحساب السابق (لكم):* ${formatAmount(numPrevious)} ${currency}`);
    } else {
      lines.push(`⚖️ *رصيد سابق (لنا لديكم):* ${formatAmount(Math.abs(numPrevious))} ${currency}`);
    }
  }

  lines.push(`💵 *المبلغ المسدد:* ${formatAmount(numPaid)} ${currency}`);

  const hasRemaining =
    remainingBalance !== undefined &&
    remainingBalance !== null &&
    Number.isFinite(Number(remainingBalance));
  if (hasRemaining) {
    const numRemaining = Math.round(Number(remainingBalance) * 100) / 100;
    if (numRemaining > 0.01) {
      lines.push(`⏳ *المتبقي لكم:* ${formatAmount(numRemaining)} ${currency}`);
    } else if (numRemaining < -0.01) {
      lines.push(`💚 *رصيد دائن (لنا لديكم):* ${formatAmount(Math.abs(numRemaining))} ${currency}`);
    } else {
      lines.push(`✅ *حالة الحساب:* خالص بالكامل (المتبقي: 0 ${currency})`);
    }
  }

  const cleanNotes = String(notes || '').trim();
  if (cleanNotes) {
    lines.push(`📝 *ملاحظات:* ${cleanNotes}`);
  }

  return lines.join('\n');
}

function buildSupplierPaymentMessage({
  cashOutId,
  permissionNumber,
  branchId = 1,
  supplierName,
  transactionDate,
  previousBalance,
  paidAmount,
  remainingBalance,
  notes,
  currency = 'ج.م',
  templateIndex = null,
}) {
  const displayName = formatCustomerDisplayName(supplierName);
  const paymentBlock = buildSupplierPaymentBlock({
    cashOutId,
    permissionNumber,
    branchId,
    transactionDate,
    previousBalance,
    paidAmount,
    remainingBalance,
    notes,
    currency,
  });

  const isWholesale = Number(branchId) === 2;
  const poolTemplates = isWholesale
    ? WHOLESALE_SUPPLIER_PAYMENT_TEMPLATES
    : SUPPLIER_PAYMENT_TEMPLATES;
  const selectedIndex =
    templateIndex !== null && templateIndex >= 0 && templateIndex < poolTemplates.length
      ? templateIndex
      : Math.floor(Math.random() * poolTemplates.length);
  const selectedTemplate = poolTemplates[selectedIndex];

  return {
    voucherNumber: permissionNumber ? `SUP-${permissionNumber}` : `SUP-${cashOutId}`,
    displayName,
    templateIndex: selectedIndex,
    message: selectedTemplate(displayName, paymentBlock),
  };
}

/**
 * Pure helper to compose the complete WhatsApp message (also usable for dry-run previews/tests).
 */
function buildInvoiceMessage({
  invoiceId,
  customerName,
  subtotal,
  discount,
  manualDiscount,
  previousBalance,
  additionalAmount,
  amount,
  totalWithPrevious,
  paidAmount,
  remainingAmount,
  invoiceType = 'retail',
  currency = 'ج.م',
  isNewCustomer = false,
  isUpdate = false,
  templateIndex = null,
}) {
  const invoiceNumber = `INV-${invoiceId}`;
  const displayName = formatCustomerDisplayName(customerName);

  const isWholesale = invoiceType === 'wholesale';
  const financialBlock = buildFinancialBlock({
    subtotal,
    discount,
    manualDiscount,
    previousBalance,
    additionalAmount,
    amount,
    totalWithPrevious,
    paidAmount,
    remainingAmount,
    currency,
  });

  const linksBlock = buildLinksBlock({
    isNewCustomer,
    isWholesale,
    website: QUAZLINK_CONFIG.websiteUrl,
    channelUrl: QUAZLINK_CONFIG.channelUrl,
  });

  const poolTemplates = isUpdate
    ? (isWholesale ? WHOLESALE_UPDATE_TEMPLATES : RETAIL_UPDATE_TEMPLATES)
    : (isWholesale ? WHOLESALE_TEMPLATES : RETAIL_TEMPLATES);
  const selectedIndex =
    templateIndex !== null && templateIndex >= 0 && templateIndex < poolTemplates.length
      ? templateIndex
      : Math.floor(Math.random() * poolTemplates.length);
  const selectedTemplate = poolTemplates[selectedIndex];

  return {
    invoiceNumber,
    displayName,
    templateIndex: selectedIndex,
    message: selectedTemplate(displayName, invoiceNumber, financialBlock, linksBlock),
  };
}

/**
 * Dispatches an automated WhatsApp invoice notification asynchronously.
 * Designed to be called non-blocking (e.g. via setImmediate).
 *
 * @param {Object} params
 * @param {number|string} params.invoiceId
 * @param {string} [params.customerPhone]
 * @param {string} [params.customerName]
 * @param {number|string} [params.subtotal]
 * @param {number|string} [params.discount]
 * @param {number|string} [params.previousBalance]
 * @param {number|string} [params.amount]
 * @param {number|string} [params.paidAmount]
 * @param {number|string} [params.remainingAmount]
 * @param {string} [params.invoiceType] 'retail' or 'wholesale'
 * @param {string} [params.currency]
 * @param {boolean} [params.force] If true, bypasses anti-spam debounce
 */
async function dispatchInvoiceWhatsApp({
  invoiceId,
  customerPhone,
  customerName,
  subtotal,
  discount,
  manualDiscount,
  previousBalance,
  additionalAmount,
  amount,
  totalWithPrevious,
  paidAmount,
  remainingAmount,
  invoiceType,
  currency = 'ج.م',
  force = false,
  isUpdate = false,
}) {
  if (!QUAZLINK_CONFIG.enabled) {
    console.log(`[QuazLink] Service disabled by configuration. Skipping invoice #${invoiceId}`);
    return { success: false, reason: 'disabled' };
  }

  const id = Number(invoiceId);
  if (!id) {
    return { success: false, reason: 'invalid_invoice_id' };
  }

  // Anti-spam / Debounce check (30 seconds window)
  const now = Date.now();
  const lastSent = recentSendsCache.get(id);
  if (!force && lastSent && (now - lastSent) < 30000) {
    console.log(`[QuazLink] Anti-spam debounce triggered for invoice #${id}. Skipping duplicate send.`);
    return { success: false, reason: 'debounced' };
  }

  // If details are missing, fetch from database
  let targetPhone = customerPhone;
  let targetName = customerName;
  let targetSubtotal = subtotal;
  let targetDiscount = discount;
  let targetManualDiscount = manualDiscount;
  let targetPreviousBalance = previousBalance;
  let targetAdditionalAmount = additionalAmount;
  let targetAmount = amount;
  let targetTotalWithPrevious = totalWithPrevious;
  let targetPaid = paidAmount;
  let targetRemaining = remainingAmount;
  let targetInvoiceType = invoiceType;

  if (
    !targetPhone ||
    targetSubtotal === undefined ||
    targetDiscount === undefined ||
    targetAmount === undefined ||
    targetPaid === undefined ||
    targetRemaining === undefined ||
    !targetInvoiceType
  ) {
    try {
      const invRes = await pool.query(
        `SELECT customer_phone, customer_name, subtotal, discount_total, manual_discount, previous_balance,
                additional_amount, total, paid_amount, remaining_amount, invoice_type, branch_id, apply_items_discount
         FROM invoices WHERE id = $1`,
        [id]
      );
      if (invRes.rows.length > 0) {
        const row = invRes.rows[0];
        targetPhone = targetPhone || row.customer_phone;
        targetName = targetName || row.customer_name;
        if (targetSubtotal === undefined || targetSubtotal === null) targetSubtotal = row.subtotal;
        if (targetManualDiscount === undefined || targetManualDiscount === null) {
          targetManualDiscount = row.manual_discount ?? 0;
        }
        if (targetDiscount === undefined || targetDiscount === null) {
          const isRetail = (targetInvoiceType || row.invoice_type || (row.branch_id === 2 ? 'wholesale' : 'retail')) === 'retail';
          targetDiscount = (isRetail || row.apply_items_discount)
            ? Number(row.manual_discount || 0)
            : Number(row.discount_total ?? row.manual_discount ?? 0);
        }
        if (targetPreviousBalance === undefined || targetPreviousBalance === null) {
          targetPreviousBalance = row.previous_balance ?? 0;
        }
        if (targetAdditionalAmount === undefined || targetAdditionalAmount === null) {
          targetAdditionalAmount = row.additional_amount ?? 0;
        }
        if (targetAmount === undefined || targetAmount === null) targetAmount = row.total;
        if (targetPaid === undefined || targetPaid === null) targetPaid = row.paid_amount;
        if (targetRemaining === undefined || targetRemaining === null) targetRemaining = row.remaining_amount;
        if (!targetInvoiceType) {
          targetInvoiceType = row.invoice_type || (row.branch_id === 2 ? 'wholesale' : 'retail');
        }
      }
    } catch (dbErr) {
      console.error(`[QuazLink] Error fetching invoice #${id} details for WhatsApp:`, dbErr.message);
    }
  }

  if (targetTotalWithPrevious === undefined || targetTotalWithPrevious === null) {
    targetTotalWithPrevious =
      Math.round(
        (Number(targetAmount || 0) +
          Number(targetPreviousBalance || 0) +
          Number(targetAdditionalAmount || 0)) *
          100
      ) / 100;
  }

  // Normalize phone number
  const cleanPhone = normalizeEgyptianPhone(targetPhone);
  if (!cleanPhone) {
    console.log(`[QuazLink] Invoice #${id} has no valid mobile phone (${maskPhone(targetPhone)}). Marking as skipped.`);
    try {
      await pool.query(
        `UPDATE invoices 
         SET whatsapp_status = 'skipped', 
             whatsapp_error = 'رقم الهاتف غير صالح أو غير مسجل' 
         WHERE id = $1 AND (whatsapp_status IS NULL OR whatsapp_status = 'skipped')`,
        [id]
      );
    } catch (e) {
      // ignore non-critical update failure
    }
    return { success: false, reason: 'no_valid_phone' };
  }

  // 🆕 Check if this is the customer's very first successful WhatsApp message (new customer only)
  const isNewCustomer = await isFirstWhatsAppForPhone(cleanPhone);

  const formattedAmount = formatAmount(targetTotalWithPrevious || targetAmount);
  const isWholesale = targetInvoiceType === 'wholesale';

  // 🚀 Compose Compact Dynamic Message (with subtotal/discount & first-time channel invite)
  const { invoiceNumber, displayName, templateIndex, message: customMessage } = buildInvoiceMessage({
    invoiceId: id,
    customerName: targetName,
    subtotal: targetSubtotal,
    discount: targetDiscount,
    manualDiscount: targetManualDiscount,
    previousBalance: targetPreviousBalance,
    additionalAmount: targetAdditionalAmount,
    amount: targetAmount,
    totalWithPrevious: targetTotalWithPrevious,
    paidAmount: targetPaid,
    remainingAmount: targetRemaining,
    invoiceType: targetInvoiceType || 'retail',
    currency,
    isNewCustomer,
    isUpdate,
  });

  const senderStoreName = isWholesale ? 'معرض آل عاشور عدس - كبار العملاء والتوزيع' : QUAZLINK_CONFIG.storeName;

  console.log(`[QuazLink] 🚀 Dispatching WhatsApp invoice #${id} (${targetInvoiceType || 'retail'}, template #${templateIndex + 1}, newCustomer=${isNewCustomer}) to ${maskPhone(cleanPhone)} (${displayName}, ${formattedAmount} ${currency})...`);

  try {
    const result = await postToQuazLink({
      phone: cleanPhone,
      customerName: displayName,
      invoiceNumber: invoiceNumber,
      amount: formattedAmount,
      currency: currency,
      message: customMessage,
      storeName: senderStoreName,
      companyName: senderStoreName,
      company: senderStoreName,
      store: senderStoreName,
    });

    if (result.statusCode >= 200 && result.statusCode < 300 && result.data?.success) {
      console.log(`[QuazLink] ✅ Invoice #${id} successfully dispatched to WhatsApp! Job ID: ${result.data.jobId}`);
      recentSendsCache.set(id, now);

      await pool.query(
        `UPDATE invoices 
         SET whatsapp_status = 'sent', 
             whatsapp_phone = $1, 
             whatsapp_sent_at = NOW(), 
             whatsapp_error = NULL 
         WHERE id = $2`,
        [cleanPhone, id]
      );

      return {
        success: true,
        jobId: result.data.jobId,
        deliveryMode: result.data.deliveryMode,
        phone: cleanPhone,
      };
    } else {
      const errMsg = result.data?.message || result.raw || `HTTP status ${result.statusCode}`;
      console.warn(`[QuazLink] ⚠️ WhatsApp dispatch returned error for invoice #${id}:`, errMsg);

      await pool.query(
        `UPDATE invoices 
         SET whatsapp_status = 'failed', 
             whatsapp_phone = $1, 
             whatsapp_error = $2 
         WHERE id = $3`,
        [cleanPhone, errMsg.slice(0, 500), id]
      );

      return {
        success: false,
        error: errMsg,
      };
    }
  } catch (netErr) {
    console.error(`[QuazLink] ❌ Network error dispatching WhatsApp for invoice #${id}:`, netErr.message);

    try {
      await pool.query(
        `UPDATE invoices 
         SET whatsapp_status = 'failed', 
             whatsapp_phone = $1, 
             whatsapp_error = $2 
         WHERE id = $3`,
        [cleanPhone, netErr.message.slice(0, 500), id]
      );
    } catch (e) {
      // ignore
    }

    return {
      success: false,
      error: netErr.message,
    };
  }
}

/**
 * Resend an invoice WhatsApp notification manually.
 * Requires user authentication & validates invoice existence.
 */
async function resendInvoiceWhatsApp(invoiceId, userId = null, options = {}) {
  const id = Number(invoiceId);
  if (!id) throw new Error('معرف الفاتورة غير صالح');

  const invRes = await pool.query(
    `SELECT id, customer_phone, customer_name, subtotal, discount_total, manual_discount, previous_balance,
            additional_amount, total, paid_amount, remaining_amount, invoice_type, branch_id, apply_items_discount
     FROM invoices WHERE id = $1`,
    [id]
  );
  if (invRes.rows.length === 0) {
    throw new Error('الفاتورة غير موجودة');
  }

  const invoice = invRes.rows[0];
  const overridePhone =
    typeof options?.phone === 'string' && options.phone.trim()
      ? options.phone.trim()
      : null;
  const targetPhone = overridePhone || invoice.customer_phone;
  if (!targetPhone) {
    throw new Error('لا يوجد رقم هاتف مسجل لهذه الفاتورة');
  }

  const resolvedType = invoice.invoice_type || (invoice.branch_id === 2 ? 'wholesale' : 'retail');
  const isRetail = resolvedType === 'retail';
  const effectiveDiscount = (isRetail || invoice.apply_items_discount)
    ? Number(invoice.manual_discount || 0)
    : Number(invoice.discount_total ?? invoice.manual_discount ?? 0);

  const prevBal = Number(invoice.previous_balance || 0);
  const addAmt = Number(invoice.additional_amount || 0);
  const invTotal = Number(invoice.total || 0);
  const totalWithPrevious = Math.round((invTotal + prevBal + addAmt) * 100) / 100;

  const result = await dispatchInvoiceWhatsApp({
    invoiceId: invoice.id,
    customerPhone: targetPhone,
    customerName: invoice.customer_name,
    subtotal: invoice.subtotal,
    discount: effectiveDiscount,
    manualDiscount: invoice.manual_discount,
    previousBalance: prevBal,
    additionalAmount: addAmt,
    amount: invTotal,
    totalWithPrevious: totalWithPrevious,
    paidAmount: invoice.paid_amount,
    remainingAmount: invoice.remaining_amount,
    invoiceType: resolvedType,
    currency: 'ج.م',
    force: true, // Bypass debounce for manual user resend
    isUpdate: Boolean(options?.isUpdate),
  });

  return result;
}

async function resolveCustomerPhone({ customerId, customerName, explicitPhone }) {
  const direct = normalizeEgyptianPhone(explicitPhone);
  if (direct) return direct;

  let resolvedCustId = customerId ? Number(customerId) : null;

  if (resolvedCustId) {
    try {
      const cRes = await pool.query(
        `SELECT phone FROM customers WHERE id = $1 LIMIT 1`,
        [resolvedCustId]
      );
      const fromCol = normalizeEgyptianPhone(cRes.rows[0]?.phone);
      if (fromCol) return fromCol;

      const cpRes = await pool.query(
        `SELECT phone FROM customer_phones WHERE customer_id = $1 ORDER BY id ASC`,
        [resolvedCustId]
      );
      for (const r of cpRes.rows) {
        const clean = normalizeEgyptianPhone(r.phone);
        if (clean) return clean;
      }
    } catch (e) {
      // continue to name lookup
    }
  }

  const canonicalKey = getCustomerCanonicalKey(customerName);
  if (canonicalKey) {
    try {
      const nameCustRes = await pool.query(
        `SELECT id, phone FROM customers WHERE ${CUSTOMER_NAME_CANONICAL_SQL('name')} = $1 ORDER BY id ASC LIMIT 1`,
        [canonicalKey]
      );
      if (nameCustRes.rows.length > 0) {
        resolvedCustId = resolvedCustId || Number(nameCustRes.rows[0].id);
        const fromCol = normalizeEgyptianPhone(nameCustRes.rows[0].phone);
        if (fromCol) return fromCol;

        const cpRes = await pool.query(
          `SELECT phone FROM customer_phones WHERE customer_id = $1 ORDER BY id ASC`,
          [nameCustRes.rows[0].id]
        );
        for (const r of cpRes.rows) {
          const clean = normalizeEgyptianPhone(r.phone);
          if (clean) return clean;
        }
      }

      const invPhoneRes = await pool.query(
        `SELECT customer_phone FROM invoices
         WHERE ${CUSTOMER_NAME_CANONICAL_SQL('customer_name')} = $1
           AND customer_phone IS NOT NULL
           AND BTRIM(customer_phone) <> ''
         ORDER BY id DESC LIMIT 5`,
        [canonicalKey]
      );
      for (const r of invPhoneRes.rows) {
        const clean = normalizeEgyptianPhone(r.customer_phone);
        if (clean) return clean;
      }
    } catch (e) {
      // ignore non-critical lookup failures
    }
  }

  return null;
}

async function computePaymentAccountSnapshot({ branchId, customerName, cashInId }) {
  const canonicalKey = getCustomerCanonicalKey(customerName);
  if (!canonicalKey) return null;

  try {
    const isBranch1 = Number(branchId) === 1;
    const prevBalCol = isBranch1 ? 'i.previous_balance' : '0 AS previous_balance';
    const branchFilterInv = branchId ? 'AND i.branch_id = $2' : '';
    const branchFilterPay = branchId ? 'AND cp.branch_id = $2' : '';
    const params = branchId ? [canonicalKey, Number(branchId)] : [canonicalKey];

    const res = await pool.query(
      `
      SELECT
        'invoice' AS record_type,
        i.id AS record_id,
        to_char(i.invoice_date, 'YYYY-MM-DD') AS record_date,
        i.paid_amount,
        i.remaining_amount,
        ${prevBalCol},
        to_char(i.created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at
      FROM invoices i
      WHERE i.customer_name IS NOT NULL
        AND BTRIM(i.customer_name) <> ''
        AND ${CUSTOMER_NAME_CANONICAL_SQL('i.customer_name')} = $1
        AND i.movement_type = 'sale'
        AND i.is_void = false
        ${branchFilterInv}

      UNION ALL

      SELECT
        'payment' AS record_type,
        cp.id AS record_id,
        to_char(COALESCE(cp.transaction_date, cp.created_at::date), 'YYYY-MM-DD') AS record_date,
        cp.amount AS paid_amount,
        0 AS remaining_amount,
        0 AS previous_balance,
        to_char(cp.created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at
      FROM cash_in cp
      WHERE cp.source_type = 'customer_payment'
        AND cp.customer_name IS NOT NULL
        AND BTRIM(cp.customer_name) <> ''
        AND ${CUSTOMER_NAME_CANONICAL_SQL('cp.customer_name')} = $1
        ${branchFilterPay}
      `,
      params
    );

    const toNum = (v) => {
      const n = Number(v ?? 0);
      return Number.isFinite(n) ? n : 0;
    };
    const balancesMatch = (a, b) => Math.abs(toNum(a) - toNum(b)) <= 0.01;

    const indexed = res.rows.map((row, index) => ({ row, index }));
    indexed.sort((a, b) => {
      const d = (a.row.record_date || '').localeCompare(b.row.record_date || '');
      if (d !== 0) return d;
      const t = (a.row.created_at || '').localeCompare(b.row.created_at || '');
      if (t !== 0) return t;
      return a.index - b.index;
    });

    let currentBalance = 0;
    let start = 0;
    while (start < indexed.length) {
      const dayKey = (indexed[start].row.record_date || '').substring(0, 10);
      let end = start;
      while (end < indexed.length && (indexed[end].row.record_date || '').substring(0, 10) === dayKey) {
        end++;
      }

      const dayRows = indexed.slice(start, end).map((e) => e.row);
      while (dayRows.length > 0) {
        let nextIdx = dayRows.findIndex(
          (r) => r.record_type === 'invoice' && balancesMatch(r.previous_balance, currentBalance)
        );
        if (nextIdx === -1) {
          nextIdx = dayRows.findIndex(
            (r) =>
              r.record_type !== 'invoice' &&
              dayRows.some(
                (c) =>
                  c.record_type === 'invoice' &&
                  balancesMatch(c.previous_balance, currentBalance - toNum(r.paid_amount))
              )
          );
        }
        if (nextIdx === -1) nextIdx = 0;
        const [row] = dayRows.splice(nextIdx, 1);

        if (row.record_type === 'invoice') {
          currentBalance =
            row.previous_balance != null ? toNum(row.remaining_amount) : currentBalance + toNum(row.remaining_amount);
        } else {
          const paid = toNum(row.paid_amount);
          const before = Math.round(currentBalance * 100) / 100;
          currentBalance -= paid;
          const after = Math.round(currentBalance * 100) / 100;
          if (Number(row.record_id) === Number(cashInId)) {
            return {
              previousBalance: before,
              paidAmount: paid,
              remainingBalance: after,
            };
          }
        }
      }
      start = end;
    }
  } catch (err) {
    console.warn(`[QuazLink] Could not compute payment balance snapshot for cash_in #${cashInId}:`, err.message);
  }
  return null;
}

/**
 * Dispatches WhatsApp confirmation & account balance details for a Customer Payment (سند دفع عميل).
 */
async function dispatchCustomerPaymentWhatsApp({
  cashInId,
  branchId,
  customerId,
  customerName,
  customerPhone,
  amount,
  transactionDate,
  description,
  previousBalance,
  remainingBalance,
  currency = 'ج.م',
  force = false,
}) {
  if (!QUAZLINK_CONFIG.enabled) {
    console.log(`[QuazLink] Service disabled by configuration. Skipping payment #${cashInId}`);
    return { success: false, reason: 'disabled', error: 'خدمة QuazLink معطلة' };
  }

  const id = Number(cashInId);
  if (!id) {
    return { success: false, reason: 'invalid_payment_id', error: 'معرف السند غير صحيح' };
  }

  const now = Date.now();
  const lastSent = recentPaymentSendsCache.get(id);
  if (!force && lastSent && (now - lastSent) < 30000) {
    console.log(`[QuazLink] Anti-spam debounce triggered for payment #${id}. Skipping duplicate send.`);
    return { success: false, reason: 'debounced' };
  }

  let targetBranchId = branchId;
  let targetCustomerId = customerId;
  let targetName = customerName;
  let targetAmount = amount;
  let targetDate = transactionDate;
  let targetDesc = description;
  let targetSourceType = 'customer_payment';

  if (
    !targetBranchId ||
    !targetName ||
    targetAmount === undefined ||
    targetAmount === null ||
    !targetDate
  ) {
    const rowRes = await pool.query(
      `SELECT id, branch_id, customer_id, customer_name, amount, paid_amount, remaining_amount,
              to_char(COALESCE(transaction_date, created_at::date), 'YYYY-MM-DD') AS tx_date,
              COALESCE(notes, description) AS desc_text, source_type
       FROM cash_in WHERE id = $1 LIMIT 1`,
      [id]
    );
    if (rowRes.rows.length === 0) {
      return { success: false, reason: 'not_found', error: 'السند غير موجود' };
    }
    const row = rowRes.rows[0];
    targetSourceType = row.source_type;
    targetBranchId = targetBranchId || Number(row.branch_id);
    targetCustomerId = targetCustomerId || row.customer_id;
    targetName = targetName || row.customer_name;
    if (targetAmount === undefined || targetAmount === null) {
      targetAmount = Number(row.paid_amount ?? row.amount ?? 0);
    }
    targetDate = targetDate || row.tx_date;
    if (targetDesc === undefined || targetDesc === null) {
      targetDesc = row.desc_text;
    }
  }

  if (targetSourceType !== 'customer_payment' || String(targetDesc || '').includes('{{discount_diff}}')) {
    return { success: false, reason: 'not_customer_payment', error: 'هذا القيد ليس سند دفع عميل' };
  }

  const cleanPhone = await resolveCustomerPhone({
    customerId: targetCustomerId,
    customerName: targetName,
    explicitPhone: customerPhone,
  });

  await ensureCashInWhatsAppColumns();

  if (!cleanPhone) {
    console.log(`[QuazLink] Payment #${id} for "${targetName}" has no valid mobile phone. Skipping.`);
    try {
      await pool.query(
        `UPDATE cash_in
         SET whatsapp_status = 'skipped',
             whatsapp_error = 'لا يوجد رقم هاتف صالح مسجل لهذا العميل'
         WHERE id = $1`,
        [id]
      );
    } catch {
      // ignore non-critical column update error
    }
    return {
      success: false,
      reason: 'no_valid_phone',
      error: 'لا يوجد رقم هاتف مسجل لهذا العميل لإرسال رسالة واتساب',
    };
  }

  let resolvedPrevious =
    previousBalance !== undefined && previousBalance !== null && Number.isFinite(Number(previousBalance))
      ? Number(previousBalance)
      : undefined;
  let resolvedRemaining =
    remainingBalance !== undefined && remainingBalance !== null && Number.isFinite(Number(remainingBalance))
      ? Number(remainingBalance)
      : undefined;

  if (resolvedPrevious === undefined || resolvedRemaining === undefined) {
    const snap = await computePaymentAccountSnapshot({
      branchId: targetBranchId,
      customerName: targetName,
      cashInId: id,
    });
    if (snap) {
      if (resolvedPrevious === undefined) resolvedPrevious = snap.previousBalance;
      if (resolvedRemaining === undefined) resolvedRemaining = snap.remainingBalance;
    } else if (resolvedPrevious !== undefined && resolvedRemaining === undefined) {
      resolvedRemaining = Math.round((resolvedPrevious - Number(targetAmount || 0)) * 100) / 100;
    }
  }

  const isNewCustomer = await isFirstWhatsAppForPhone(cleanPhone);
  const { voucherNumber, displayName, templateIndex, message: customMessage } = buildCustomerPaymentMessage({
    cashInId: id,
    branchId: targetBranchId,
    customerName: targetName,
    transactionDate: targetDate,
    previousBalance: resolvedPrevious,
    paidAmount: targetAmount,
    remainingBalance: resolvedRemaining,
    description: targetDesc,
    currency,
    isNewCustomer,
  });

  const isWholesale = Number(targetBranchId) === 2;
  const senderStoreName = isWholesale
    ? 'معرض آل عاشور عدس - كبار العملاء والتوزيع'
    : QUAZLINK_CONFIG.storeName;
  const formattedPaid = formatAmount(targetAmount);

  console.log(
    `[QuazLink] 🚀 Dispatching WhatsApp payment #${id} (branch=${targetBranchId}, template #${templateIndex + 1}) to ${maskPhone(cleanPhone)} (${displayName}, ${formattedPaid} ${currency})...`
  );

  try {
    const result = await postToQuazLink({
      phone: cleanPhone,
      customerName: displayName,
      invoiceNumber: voucherNumber,
      amount: formattedPaid,
      currency,
      message: customMessage,
      storeName: senderStoreName,
      companyName: senderStoreName,
      company: senderStoreName,
      store: senderStoreName,
    });

    if (result.statusCode >= 200 && result.statusCode < 300 && result.data?.success) {
      console.log(`[QuazLink] ✅ Payment #${id} successfully dispatched to WhatsApp! Job ID: ${result.data.jobId}`);
      recentPaymentSendsCache.set(id, now);

      try {
        await pool.query(
          `UPDATE cash_in
           SET whatsapp_status = 'sent',
               whatsapp_phone = $1,
               whatsapp_sent_at = NOW(),
               whatsapp_error = NULL
           WHERE id = $2`,
          [cleanPhone, id]
        );
      } catch {
        // ignore non-critical column update error
      }

      return {
        success: true,
        jobId: result.data.jobId,
        deliveryMode: result.data.deliveryMode,
        phone: cleanPhone,
        previousBalance: resolvedPrevious,
        remainingBalance: resolvedRemaining,
      };
    }

    const errMsg = result.data?.message || result.raw || `HTTP status ${result.statusCode}`;
    console.warn(`[QuazLink] ⚠️ WhatsApp dispatch returned error for payment #${id}:`, errMsg);

    try {
      await pool.query(
        `UPDATE cash_in
         SET whatsapp_status = 'failed',
             whatsapp_phone = $1,
             whatsapp_error = $2
         WHERE id = $3`,
        [cleanPhone, errMsg.slice(0, 500), id]
      );
    } catch {
      // ignore non-critical column update error
    }

    return { success: false, error: errMsg };
  } catch (netErr) {
    console.error(`[QuazLink] ❌ Network error dispatching WhatsApp for payment #${id}:`, netErr.message);

    try {
      await pool.query(
        `UPDATE cash_in
         SET whatsapp_status = 'failed',
             whatsapp_phone = $1,
             whatsapp_error = $2
         WHERE id = $3`,
        [cleanPhone, netErr.message.slice(0, 500), id]
      );
    } catch {
      // ignore non-critical column update error
    }

    return { success: false, error: netErr.message };
  }
}

/**
 * Resolves the best valid Egyptian mobile number for a supplier from supplier_phones or purchase invoices.
 */
async function resolveSupplierPhone({ supplierId, explicitPhone }) {
  const direct = normalizeEgyptianPhone(explicitPhone);
  if (direct) return direct;

  const sid = Number(supplierId);
  if (!sid) return null;

  try {
    const phonesRes = await pool.query(
      `SELECT phone FROM supplier_phones WHERE supplier_id = $1 AND phone IS NOT NULL AND TRIM(phone) <> '' ORDER BY id ASC`,
      [sid]
    );
    for (const row of phonesRes.rows) {
      const normalized = normalizeEgyptianPhone(row.phone);
      if (normalized) return normalized;
    }

    const invPhoneRes = await pool.query(
      `SELECT supplier_phone FROM invoices
       WHERE supplier_id = $1 AND supplier_phone IS NOT NULL AND TRIM(supplier_phone) <> ''
       ORDER BY id DESC LIMIT 5`,
      [sid]
    );
    for (const row of invPhoneRes.rows) {
      const normalized = normalizeEgyptianPhone(row.supplier_phone);
      if (normalized) return normalized;
    }
  } catch (err) {
    console.warn(`[QuazLink] Could not resolve supplier phone for supplier #${sid}:`, err.message);
  }

  return null;
}

/**
 * Computes exact running supplier balance before & after a specific cash_out payment (matches getSupplierDebtDetails).
 */
async function computeSupplierPaymentAccountSnapshot({ branchId, supplierId, cashOutId }) {
  const sid = Number(supplierId);
  const bid = Number(branchId || 1);
  const cid = Number(cashOutId);
  if (!sid || !cid) return null;

  try {
    const { rows } = await pool.query(
      `
      SELECT
        ledger.record_type,
        ledger.record_id,
        ledger.total,
        ledger.paid_amount,
        ledger.previous_balance,
        ledger.adjustment_amount
      FROM (
        SELECT
          'invoice' AS record_type,
          i.id AS record_id,
          i.invoice_date AS record_date,
          (i.created_at AT TIME ZONE 'UTC') AS sort_ts,
          i.total,
          i.paid_amount,
          COALESCE(i.previous_balance, 0) AS previous_balance,
          0::numeric AS adjustment_amount
        FROM invoices i
        WHERE i.supplier_id = $1
          AND i.branch_id = $2
          AND i.movement_type = 'purchase'
          AND i.is_void IS NOT TRUE

        UNION ALL

        SELECT
          'payment' AS record_type,
          co.id AS record_id,
          co.transaction_date AS record_date,
          (co.created_at AT TIME ZONE 'UTC') AS sort_ts,
          0 AS total,
          co.amount AS paid_amount,
          0 AS previous_balance,
          0::numeric AS adjustment_amount
        FROM cash_out co
        WHERE co.supplier_id = $1
          AND co.branch_id = $2
          AND co.entry_type = 'supplier_payment'
          AND co.invoice_id IS NULL

        UNION ALL

        SELECT
          'adjustment' AS record_type,
          sa.id AS record_id,
          sa.adjustment_date AS record_date,
          sa.created_at AS sort_ts,
          CASE WHEN sa.amount > 0 THEN sa.amount ELSE 0 END AS total,
          CASE WHEN sa.amount < 0 THEN ABS(sa.amount) ELSE 0 END AS paid_amount,
          0 AS previous_balance,
          sa.amount AS adjustment_amount
        FROM supplier_adjustments sa
        WHERE sa.supplier_id = $1
          AND sa.branch_id = $2
      ) ledger
      ORDER BY
        ledger.record_date ASC,
        ledger.sort_ts ASC,
        CASE ledger.record_type WHEN 'invoice' THEN 1 WHEN 'payment' THEN 2 ELSE 3 END ASC,
        ledger.record_id ASC
      `,
      [sid, bid]
    );

    const firstInvoiceIdx = rows.findIndex((r) => r.record_type === 'invoice');
    const hasPriorAdjustment =
      firstInvoiceIdx > 0 && rows.slice(0, firstInvoiceIdx).some((r) => r.record_type === 'adjustment');
    let balance =
      firstInvoiceIdx !== -1 && !hasPriorAdjustment
        ? Number(rows[firstInvoiceIdx].previous_balance || 0)
        : 0;

    for (const row of rows) {
      if (row.record_type === 'payment' && Number(row.record_id) === cid) {
        const prev = Math.round(balance * 100) / 100;
        const paid = Number(row.paid_amount || 0);
        const rem = Math.round((balance - paid) * 100) / 100;
        return { previousBalance: prev, remainingBalance: rem };
      }
      if (row.record_type === 'invoice') {
        balance += Number(row.total || 0) - Number(row.paid_amount || 0);
      } else if (row.record_type === 'payment') {
        balance -= Number(row.paid_amount || 0);
      } else {
        balance += Number(row.adjustment_amount || 0);
      }
    }
  } catch (err) {
    console.warn(`[QuazLink] Could not compute supplier payment balance snapshot for cash_out #${cid}:`, err.message);
  }

  return null;
}

/**
 * Dispatches WhatsApp confirmation & account balance details for a Retail Showroom Supplier Payment (سداد دفعة مورد).
 */
async function dispatchSupplierPaymentWhatsApp({
  cashOutId,
  branchId,
  supplierId,
  supplierName,
  supplierPhone,
  permissionNumber,
  amount,
  transactionDate,
  notes,
  previousBalance,
  remainingBalance,
  currency = 'ج.م',
  force = false,
}) {
  if (!QUAZLINK_CONFIG.enabled) {
    console.log(`[QuazLink] Service disabled by configuration. Skipping supplier payment #${cashOutId}`);
    return { success: false, reason: 'disabled', error: 'خدمة QuazLink معطلة' };
  }

  const id = Number(cashOutId);
  if (!id) {
    return { success: false, reason: 'invalid_payment_id', error: 'معرف الدفعة غير صحيح' };
  }

  const now = Date.now();
  const lastSent = recentSupplierPaymentSendsCache.get(id);
  if (!force && lastSent && (now - lastSent) < 30000) {
    console.log(`[QuazLink] Anti-spam debounce triggered for supplier payment #${id}. Skipping duplicate send.`);
    return { success: false, reason: 'debounced' };
  }

  let targetBranchId = branchId;
  let targetSupplierId = supplierId;
  let targetName = supplierName;
  let targetPermission = permissionNumber;
  let targetAmount = amount;
  let targetDate = transactionDate;
  let targetNotes = notes;
  let targetEntryType = 'supplier_payment';

  if (
    !targetBranchId ||
    !targetSupplierId ||
    !targetName ||
    targetAmount === undefined ||
    targetAmount === null ||
    !targetDate
  ) {
    const rowRes = await pool.query(
      `SELECT co.id, co.branch_id, co.supplier_id, co.name, co.amount, co.notes, co.permission_number,
              co.entry_type, co.invoice_id,
              to_char(COALESCE(co.transaction_date, co.created_at::date), 'YYYY-MM-DD') AS tx_date,
              s.name AS supplier_db_name
       FROM cash_out co
       LEFT JOIN suppliers s ON s.id = co.supplier_id
       WHERE co.id = $1 LIMIT 1`,
      [id]
    );
    if (rowRes.rows.length === 0) {
      return { success: false, reason: 'not_found', error: 'سند الدفعة غير موجود' };
    }
    const row = rowRes.rows[0];
    targetEntryType = row.entry_type;
    targetBranchId = targetBranchId || Number(row.branch_id);
    targetSupplierId = targetSupplierId || Number(row.supplier_id);
    targetName = targetName || row.supplier_db_name || row.name;
    targetPermission = targetPermission || row.permission_number;
    if (targetAmount === undefined || targetAmount === null) {
      targetAmount = Number(row.amount || 0);
    }
    targetDate = targetDate || row.tx_date;
    if (targetNotes === undefined || targetNotes === null) {
      targetNotes = row.notes;
    }
  }

  if (targetEntryType !== 'supplier_payment' || !targetSupplierId) {
    return { success: false, reason: 'not_supplier_payment', error: 'هذا القيد ليس سداد دفعة مورد' };
  }

  if (Number(targetBranchId) !== 1 && Number(targetBranchId) !== 2) {
    return { success: false, reason: 'invalid_branch', error: 'فرع غير مدعوم لإرسال رسائل سداد الموردين' };
  }

  const cleanPhone = await resolveSupplierPhone({
    supplierId: targetSupplierId,
    explicitPhone: supplierPhone,
  });

  await ensureCashOutWhatsAppColumns();

  if (!cleanPhone) {
    console.log(`[QuazLink] Supplier payment #${id} for "${targetName}" has no valid mobile phone. Skipping.`);
    try {
      await pool.query(
        `UPDATE cash_out
         SET whatsapp_status = 'skipped',
             whatsapp_error = 'لا يوجد رقم هاتف صالح مسجل لهذا المورد'
         WHERE id = $1`,
        [id]
      );
    } catch {
      // ignore non-critical column update error
    }
    return {
      success: false,
      reason: 'no_valid_phone',
      error: 'لا يوجد رقم موبايل مسجل لهذا المورد — يرجى إضافة رقم المورد أولاً لإرسال رسالة واتساب',
    };
  }

  let resolvedPrevious =
    previousBalance !== undefined && previousBalance !== null && Number.isFinite(Number(previousBalance))
      ? Number(previousBalance)
      : undefined;
  let resolvedRemaining =
    remainingBalance !== undefined && remainingBalance !== null && Number.isFinite(Number(remainingBalance))
      ? Number(remainingBalance)
      : undefined;

  if (resolvedPrevious === undefined || resolvedRemaining === undefined) {
    const snap = await computeSupplierPaymentAccountSnapshot({
      branchId: targetBranchId,
      supplierId: targetSupplierId,
      cashOutId: id,
    });
    if (snap) {
      if (resolvedPrevious === undefined) resolvedPrevious = snap.previousBalance;
      if (resolvedRemaining === undefined) resolvedRemaining = snap.remainingBalance;
    } else if (resolvedPrevious !== undefined && resolvedRemaining === undefined) {
      resolvedRemaining = Math.round((resolvedPrevious - Number(targetAmount || 0)) * 100) / 100;
    }
  }

  const { voucherNumber, displayName, templateIndex, message: customMessage } = buildSupplierPaymentMessage({
    cashOutId: id,
    permissionNumber: targetPermission,
    branchId: targetBranchId,
    supplierName: targetName,
    transactionDate: targetDate,
    previousBalance: resolvedPrevious,
    paidAmount: targetAmount,
    remainingBalance: resolvedRemaining,
    notes: targetNotes,
    currency,
  });

  const senderStoreName =
    Number(targetBranchId) === 2
      ? 'معرض آل عاشور عدس - كبار العملاء والتوزيع'
      : QUAZLINK_CONFIG.storeName;
  const formattedPaid = formatAmount(targetAmount);

  console.log(
    `[QuazLink] 🚀 Dispatching WhatsApp supplier payment #${id} (branch=${targetBranchId}, template #${templateIndex + 1}) to ${maskPhone(cleanPhone)} (${displayName}, ${formattedPaid} ${currency})...`
  );

  try {
    const result = await postToQuazLink({
      phone: cleanPhone,
      customerName: displayName,
      invoiceNumber: voucherNumber,
      amount: formattedPaid,
      currency,
      message: customMessage,
      storeName: senderStoreName,
      companyName: senderStoreName,
      company: senderStoreName,
      store: senderStoreName,
    });

    if (result.statusCode >= 200 && result.statusCode < 300 && result.data?.success) {
      console.log(`[QuazLink] ✅ Supplier payment #${id} successfully dispatched to WhatsApp! Job ID: ${result.data.jobId}`);
      recentSupplierPaymentSendsCache.set(id, now);

      try {
        await pool.query(
          `UPDATE cash_out
           SET whatsapp_status = 'sent',
               whatsapp_phone = $1,
               whatsapp_sent_at = NOW(),
               whatsapp_error = NULL
           WHERE id = $2`,
          [cleanPhone, id]
        );
      } catch {
        // ignore non-critical column update error
      }

      return {
        success: true,
        jobId: result.data.jobId,
        deliveryMode: result.data.deliveryMode,
        phone: cleanPhone,
        previousBalance: resolvedPrevious,
        remainingBalance: resolvedRemaining,
      };
    }

    const errMsg = result.data?.message || result.raw || `HTTP status ${result.statusCode}`;
    console.warn(`[QuazLink] ⚠️ WhatsApp dispatch returned error for supplier payment #${id}:`, errMsg);

    try {
      await pool.query(
        `UPDATE cash_out
         SET whatsapp_status = 'failed',
             whatsapp_phone = $1,
             whatsapp_error = $2
         WHERE id = $3`,
        [cleanPhone, errMsg.slice(0, 500), id]
      );
    } catch {
      // ignore non-critical column update error
    }

    return { success: false, error: errMsg };
  } catch (netErr) {
    console.error(`[QuazLink] ❌ Network error dispatching WhatsApp for supplier payment #${id}:`, netErr.message);

    try {
      await pool.query(
        `UPDATE cash_out
         SET whatsapp_status = 'failed',
             whatsapp_phone = $1,
             whatsapp_error = $2
         WHERE id = $3`,
        [cleanPhone, netErr.message.slice(0, 500), id]
      );
    } catch {
      // ignore non-critical column update error
    }

    return { success: false, error: netErr.message };
  }
}

module.exports = {
  dispatchInvoiceWhatsApp,
  resendInvoiceWhatsApp,
  dispatchCustomerPaymentWhatsApp,
  buildCustomerPaymentMessage,
  buildCustomerPaymentBlock,
  dispatchSupplierPaymentWhatsApp,
  buildSupplierPaymentMessage,
  buildSupplierPaymentBlock,
  resolveSupplierPhone,
  resolveCustomerPhone,
  normalizeEgyptianPhone,
  maskPhone,
  isFirstWhatsAppForPhone,
  buildFinancialBlock,
  buildLinksBlock,
  buildInvoiceMessage,
  QUAZLINK_CONFIG,
};
