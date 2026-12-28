// إشعارات Web Push للموبايل (PWA). المفاتيح من متغيرات البيئة فقط.
// لو المفاتيح مش موجودة، الدوال بتتخطى الإرسال بهدوء ويفضل صندوق رسائل التطبيق شغال.
let webpush = null;
try { webpush = require('web-push'); } catch (e) { /* الحزمة لسه ما اتثبتتش */ }

function pushConfigured() {
  return !!(webpush && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function initPush() {
  if (!pushConfigured()) return false;
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  return true;
}

// يبعت إشعار لاشتراك واحد. يرجع {ok} أو {gone:true} لو الاشتراك انتهى ولازم يتمسح.
async function sendPush(subscription, payload) {
  if (!initPush()) return { ok: false, skipped: true };
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload));
    return { ok: true };
  } catch (e) {
    if (e && (e.statusCode === 404 || e.statusCode === 410)) return { ok: false, gone: true };
    console.error('Push send error:', e && e.message);
    return { ok: false, error: String(e && e.message || e) };
  }
}

module.exports = { pushConfigured, sendPush };
