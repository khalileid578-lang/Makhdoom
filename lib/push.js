// إشعارات Web Push للموبايل (PWA).
// الأولوية لمتغيرات VAPID في البيئة لو موجودة. لو مش موجودة، بنولّد زوج مفاتيح
// مرة واحدة ونحفظه في جدول إعدادات إضافي (app_settings) في نفس قاعدة البيانات،
// وبعدها نعيد استخدام نفس الزوج في كل تشغيل. المفتاح الخاص لا يخرج من السيرفر أبدًا:
// أي دالة أو API هنا ترجع المفتاح العام فقط.
const db = require('../db/client');

let webpush = null;
try { webpush = require('web-push'); } catch (e) { /* الحزمة لسه ما اتثبتتش */ }

const SETTINGS_KEY = 'vapid_keys';
let keysPromise = null;
let configuredFor = null;

function isValidKeyPair(keys) {
  if (!keys || typeof keys.publicKey !== 'string' || typeof keys.privateKey !== 'string') return false;
  try {
    return Buffer.from(keys.publicKey, 'base64url').length === 65 &&
      Buffer.from(keys.privateKey, 'base64url').length === 32;
  } catch (e) {
    return false;
  }
}

async function ensureSettingsTable() {
  await db.execute(`CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now'))
  )`);
}

async function readStoredKeys() {
  const r = await db.execute({
    sql: 'SELECT value FROM app_settings WHERE key = ?',
    args: [SETTINGS_KEY]
  });
  if (!r.rows.length) return null;
  try {
    const keys = JSON.parse(r.rows[0].value);
    return isValidKeyPair(keys) ? keys : null;
  } catch (e) {
    return null;
  }
}

async function loadOrCreateKeys() {
  if (!webpush) return null;

  const envKeys = {
    publicKey: process.env.VAPID_PUBLIC_KEY,
    privateKey: process.env.VAPID_PRIVATE_KEY
  };
  if (isValidKeyPair(envKeys)) return envKeys;

  await ensureSettingsTable();
  const stored = await readStoredKeys();
  if (stored) return stored;

  // INSERT OR IGNORE بيخلي أول زوج يوصل هو الثابت حتى لو كذا نسخة سيرفر
  // بدأت في نفس اللحظة على Vercel، وبعدها الكل يقرأ نفس الزوج المحفوظ.
  const generated = webpush.generateVAPIDKeys();
  await db.execute({
    sql: 'INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)',
    args: [SETTINGS_KEY, JSON.stringify(generated)]
  });

  const saved = await readStoredKeys();
  if (saved) return saved;

  // صف موجود لكنه تالف/غير صالح: نستبدله بشرط إنه لسه نفس القيمة التالفة،
  // عشان ما نمسحش زوجًا صالحًا كتبته نسخة تانية في نفس الوقت.
  const current = await db.execute({
    sql: 'SELECT value FROM app_settings WHERE key = ?',
    args: [SETTINGS_KEY]
  });
  if (current.rows.length) {
    await db.execute({
      sql: "UPDATE app_settings SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?",
      args: [JSON.stringify(generated), SETTINGS_KEY, current.rows[0].value]
    });
    return (await readStoredKeys()) || generated;
  }
  return generated;
}

function getKeys() {
  if (!keysPromise) {
    keysPromise = loadOrCreateKeys().catch(err => {
      keysPromise = null; // اسمح بإعادة المحاولة في طلب لاحق بدل تثبيت الفشل
      throw err;
    });
  }
  return keysPromise;
}

// يرجع المفتاح العام فقط (آمن للعرض في الواجهة)، أو null لو الإشعارات غير متاحة.
async function getPushPublicKey() {
  try {
    const keys = await getKeys();
    return keys ? keys.publicKey : null;
  } catch (e) {
    console.error('Push keys error:', e && e.message);
    return null;
  }
}

async function pushConfigured() {
  return !!(await getPushPublicKey());
}

async function initPush() {
  const keys = await getKeys();
  if (!keys) return false;
  if (configuredFor !== keys.publicKey) {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
      keys.publicKey,
      keys.privateKey
    );
    configuredFor = keys.publicKey;
  }
  return true;
}

// يبعت إشعار لاشتراك واحد. يرجع {ok} أو {gone:true} لو الاشتراك انتهى ولازم يتمسح.
async function sendPush(subscription, payload) {
  try {
    if (!(await initPush())) return { ok: false, skipped: true };
  } catch (e) {
    console.error('Push init error:', e && e.message);
    return { ok: false, skipped: true };
  }
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload));
    return { ok: true };
  } catch (e) {
    if (e && (e.statusCode === 404 || e.statusCode === 410)) return { ok: false, gone: true };
    console.error('Push send error:', e && e.message);
    return { ok: false, error: String(e && e.message || e) };
  }
}

module.exports = { pushConfigured, getPushPublicKey, sendPush };
