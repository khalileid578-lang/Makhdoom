// PWA + أوفلاين + مزامنة + آية اليوم + إشعارات — طبقة مضافة فوق الموقع الحالي من غير تغيير وظائفه.
// العمليات القابلة للأوفلاين: حضور/غياب المخدومين والخدام، إضافة/تعديل/حذف مخدوم، ربط خادم مسؤول.
// عمليات أونلاين فقط: إنشاء/تعديل حسابات المستخدمين وكلمات المرور وربط تليجرام والنسخة الاحتياطية
// (لأنها حساسة أمنيًا أو ملف بيتنزل من السيرفر).
(function () {
  'use strict';
  const CACHE_KEY = 'makhdoom_cache_v1';
  const QUEUE_KEY = 'makhdoom_queue_v1';
  const ERR_KEY = 'makhdoom_sync_error_v1';
  let syncing = false;
  let deferredInstall = null;

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
      catch (e) { return fallback; }
    },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {} }
  };
  const getCache = () => store.get(CACHE_KEY, {});
  const setCache = c => store.set(CACHE_KEY, c);
  const getQueue = () => store.get(QUEUE_KEY, []);
  const setQueue = q => { store.set(QUEUE_KEY, q); renderStatus(); };

  function isQueueable(url, method) {
    if (method === 'GET') return false;
    if (url.startsWith('/api/attendance') || url.startsWith('/api/servant-attendance')) return true;
    if (url === '/api/members' && method === 'POST') return true;
    if (/^\/api\/members\/-?\d+$/.test(url) && (method === 'PUT' || method === 'DELETE')) return true;
    return false;
  }

  async function rawFetch(url, opts) {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(data.error || 'خطأ');
      err.status = r.status;
      throw err;
    }
    return data;
  }

  function cacheGet(url) {
    const c = getCache();
    return Object.prototype.hasOwnProperty.call(c, url) ? c[url] : undefined;
  }
  function cacheSet(url, data) {
    const c = getCache();
    c[url] = data;
    setCache(c);
  }

  // تحديث الكاش المحلي فورًا عشان الشاشة تعكس العملية وهي أوفلاين
  function optimistic(url, method, body) {
    if (url.startsWith('/api/attendance') || url.startsWith('/api/servant-attendance')) {
      const isServant = url.startsWith('/api/servant-attendance');
      const key = (isServant ? '/api/servant-attendance?date=' : '/api/attendance?date=') + body.date;
      const rows = cacheGet(key);
      if (Array.isArray(rows)) {
        const idField = isServant ? 'khadem_id' : 'member_id';
        const idVal = isServant ? body.khadem_id : body.member_id;
        rows.forEach(r => {
          if (Number(r[idField]) === Number(idVal)) {
            if (method === 'DELETE') { r.present = null; r.reason = null; }
            else { r.present = body.present ? 1 : 0; r.reason = body.present ? null : (body.reason || null); }
          }
        });
        cacheSet(key, rows);
      }
      return { ok: true, queued: true };
    }
    if (url === '/api/members' && method === 'POST') {
      const tempId = -Date.now();
      const member = { ...body, id: tempId, active: 1, khadem_name: null };
      const rows = cacheGet('/api/members');
      if (Array.isArray(rows)) { rows.push(member); cacheSet('/api/members', rows); }
      // حضور لنفس التاريخ: ضيف صف للمخدوم الجديد لو الكاش موجود
      return member;
    }
    const m = url.match(/^\/api\/members\/(-?\d+)$/);
    if (m) {
      const id = Number(m[1]);
      const rows = cacheGet('/api/members');
      if (Array.isArray(rows)) {
        if (method === 'DELETE') cacheSet('/api/members', rows.filter(r => Number(r.id) !== id));
        else {
          rows.forEach(r => { if (Number(r.id) === id) Object.assign(r, body); });
          cacheSet('/api/members', rows);
        }
      }
      return { ok: true, queued: true };
    }
    return { ok: true, queued: true };
  }

  function enqueue(url, method, body) {
    const q = getQueue();
    // دمج العمليات المتكررة على نفس الحضور/نفس المخدوم المؤقت
    const keyOf = op => {
      if (op.url.startsWith('/api/attendance')) return 'att:' + op.body.member_id + ':' + op.body.date;
      if (op.url.startsWith('/api/servant-attendance')) return 'srv:' + op.body.khadem_id + ':' + op.body.date;
      return null;
    };
    const key = keyOf({ url, body });
    if (key) {
      const idx = q.findIndex(op => keyOf(op) === key);
      if (idx >= 0) q.splice(idx, 1);
    }
    // تعديل مخدوم لسه ما اتزامنش: ادمجه في عملية الإضافة نفسها
    const m = url.match(/^\/api\/members\/(-\d+)$/);
    if (m && method === 'PUT') {
      const create = q.find(op => op.url === '/api/members' && op.method === 'POST' && op.tempId === Number(m[1]));
      if (create) { Object.assign(create.body, body); setQueue(q); return; }
    }
    if (m && method === 'DELETE') {
      const idx = q.findIndex(op => op.url === '/api/members' && op.method === 'POST' && op.tempId === Number(m[1]));
      if (idx >= 0) {
        q.splice(idx, 1);
        setQueue(q.filter(op => !(op.body && Number(op.body.member_id) === Number(m[1]))));
        return;
      }
    }
    const op = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), url, method, body, ts: Date.now() };
    if (url === '/api/members' && method === 'POST') op.tempId = body.__tempId;
    if (op.body) delete op.body.__tempId;
    q.push(op);
    setQueue(q);
  }

  async function api(url, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : undefined;

    if (method === 'GET') {
      if (navigator.onLine && getQueue().length) { try { await syncQueue(); } catch (e) {} }
      try {
        const data = await rawFetch(url, opts);
        cacheSet(url, data);
        return data;
      } catch (e) {
        const cached = cacheGet(url);
        if (cached !== undefined && (!e.status || e.status >= 500)) return cached;
        throw e;
      }
    }

    if (!isQueueable(url, method)) {
      if (!navigator.onLine) {
        throw new Error('العملية دي محتاجة نت (حسابات المستخدمين وكلمات المرور والنسخة الاحتياطية أونلاين بس). باقي الشغل شغال أوفلاين وهيتزامن لوحده.');
      }
      return rawFetch(url, opts);
    }

    // عملية قابلة للأوفلاين: حدّث الشاشة والكاش فورًا، وبعدين زامن
    const result = optimistic(url, method, body || {});
    const queueBody = { ...(body || {}) };
    if (url === '/api/members' && method === 'POST') queueBody.__tempId = result.id;
    enqueue(url, method, queueBody);
    if (navigator.onLine) syncQueue();
    return result;
  }

  async function syncQueue() {
    if (syncing || !navigator.onLine) { renderStatus(); return; }
    let q = getQueue();
    if (!q.length) { renderStatus(); return; }
    syncing = true;
    renderStatus();
    const idMap = {};
    try {
      while (q.length) {
        const op = q[0];
        let url = op.url;
        const body = { ...(op.body || {}) };
        const m = url.match(/^\/api\/members\/(-\d+)$/);
        if (m && idMap[m[1]]) url = '/api/members/' + idMap[m[1]];
        if (body.member_id && idMap[String(body.member_id)]) body.member_id = idMap[String(body.member_id)];
        try {
          const data = await rawFetch(url, { method: op.method, body: JSON.stringify(body) });
          if (op.tempId && data && data.id) {
            idMap[String(op.tempId)] = data.id;
            const rows = cacheGet('/api/members');
            if (Array.isArray(rows)) {
              rows.forEach(r => { if (Number(r.id) === Number(op.tempId)) r.id = data.id; });
              cacheSet('/api/members', rows);
            }
          }
          q.shift();
          setQueue(q);
        } catch (e) {
          if (e.status && e.status >= 400 && e.status < 500) {
            // رفض نهائي من السيرفر (صلاحية/بيانات): شيل العملية وبلّغ المستخدم
            q.shift();
            setQueue(q);
            store.set(ERR_KEY, 'عملية اترفضت من السيرفر ومتسجلتش: ' + e.message);
            continue;
          }
          break; // نت/سيرفر: حاول تاني بعدين
        }
      }
    } finally {
      syncing = false;
      renderStatus();
    }
  }

  // ---------- واجهة الحالة والآية والإشعارات ----------
  function el(html) {
    const d = document.createElement('div');
    d.innerHTML = html;
    return d.firstElementChild;
  }

  function renderStatus() {
    const bar = document.getElementById('pwaStatus');
    if (!bar) return;
    const pending = getQueue().length;
    const err = store.get(ERR_KEY, null);
    let text;
    if (!navigator.onLine) text = '📴 بدون نت — شغال أوفلاين' + (pending ? ` (${pending} عملية مستنية المزامنة)` : '');
    else if (syncing) text = '🔄 بيزامن...';
    else if (pending) text = `⏳ ${pending} عملية مستنية المزامنة`;
    else text = '✅ متزامن مع السيرفر';
    bar.querySelector('.pwa-status-text').textContent = text;
    const errBox = bar.querySelector('.pwa-status-error');
    if (errBox) {
      errBox.textContent = err || '';
      errBox.style.display = err ? 'block' : 'none';
    }
  }

  function cairoToday() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }

  async function loadVerse() {
    const box = document.getElementById('dailyVerse');
    if (!box) return;
    let verse = null;
    try { verse = await api('/api/daily-verse'); } catch (e) {}
    if (!verse || verse.date !== cairoToday()) {
      try {
        const verses = await (await fetch('/verses.json')).json();
        const days = Math.floor(Date.parse(cairoToday() + 'T00:00:00Z') / 86400000);
        const v = verses[((days % verses.length) + verses.length) % verses.length];
        verse = { text: v.text, reference: v.reference };
      } catch (e) {}
    }
    if (!verse) return;
    box.innerHTML = `
      <div class="card verse-card">
        <h3>📖 آية اليوم</h3>
        <p class="verse-text">«${verse.text}»</p>
        <p class="verse-ref">(${verse.reference})</p>
        <p class="verse-reminder">متنساش تفتقد أولادك</p>
      </div>`;
  }

  async function loadNotifications() {
    const panel = document.getElementById('notifPanel');
    if (!panel) return;
    let data = { notifications: [], unread: 0 };
    try { data = await api('/api/notifications'); } catch (e) {}
    const badge = document.getElementById('notifBadge');
    if (badge) {
      badge.textContent = data.unread ? String(data.unread) : '';
      badge.style.display = data.unread ? 'inline-block' : 'none';
    }
    panel.innerHTML = data.notifications.length
      ? data.notifications.map(n => `
          <div class="notif-item ${n.read_at ? '' : 'unread'}">
            <b>${n.title}</b>
            <div style="white-space:pre-wrap;">${n.body}</div>
            <small>${n.created_at || ''}</small>
          </div>`).join('')
      : '<div class="notif-item">مفيش رسائل لسه. آية اليوم والتقرير الأسبوعي هيظهروا هنا.</div>';
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const arr = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  async function enablePush() {
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        alert('المتصفح ده مش بيدعم إشعارات الموبايل. على آيفون: ثبّت التطبيق على الشاشة الرئيسية الأول وبعدين فعّل الإشعارات من جواه.');
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { alert('لازم توافق على إذن الإشعارات عشان توصلك آية اليوم والتقرير.'); return; }
      const keyData = await rawFetch('/api/push/public-key');
      if (!keyData.configured || !keyData.publicKey) {
        alert('إشعارات الموبايل لسه مش مفعّلة على السيرفر (مفاتيح VAPID). رسائل التطبيق شغالة عادي من زرار الرسائل.');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyData.publicKey)
      });
      await rawFetch('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
      alert('تم تفعيل إشعارات الموبايل ✅ هتوصلك آية اليوم والتقرير الأسبوعي.');
    } catch (e) {
      alert('حصل خطأ أثناء تفعيل الإشعارات: ' + e.message);
    }
  }

  function injectDashboardUI() {
    const container = document.querySelector('.container');
    if (!container || document.getElementById('pwaStatus')) return;
    const status = el(`
      <div id="pwaStatus" class="card pwa-status">
        <span class="pwa-status-text"></span>
        <span class="pwa-status-actions">
          <button class="btn secondary" id="syncNowBtn">🔄 زامن دلوقتي</button>
          <button class="btn secondary" id="installBtn" style="display:none">📲 ثبّت التطبيق</button>
          <button class="btn secondary" id="pushBtn">🔔 فعّل إشعارات الموبايل</button>
          <button class="btn" id="notifBtn">✉️ رسائل التطبيق <span id="notifBadge" class="notif-badge" style="display:none"></span></button>
        </span>
        <div class="pwa-status-error" style="display:none;color:#c0392b;"></div>
      </div>`);
    container.insertBefore(status, container.firstChild);
    const verse = el('<div id="dailyVerse"></div>');
    container.insertBefore(verse, status.nextSibling);
    const panelWrap = el('<div id="notifWrap" style="display:none"><div class="card"><h3>✉️ رسائل التطبيق</h3><div id="notifPanel"></div></div></div>');
    container.insertBefore(panelWrap, verse.nextSibling);

    document.getElementById('syncNowBtn').onclick = () => { store.set(ERR_KEY, null); syncQueue(); };
    document.getElementById('pushBtn').onclick = enablePush;
    document.getElementById('installBtn').onclick = async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      await deferredInstall.userChoice;
      deferredInstall = null;
      document.getElementById('installBtn').style.display = 'none';
    };
    document.getElementById('notifBtn').onclick = async () => {
      const wrap = document.getElementById('notifWrap');
      const open = wrap.style.display !== 'none';
      wrap.style.display = open ? 'none' : 'block';
      if (!open) {
        await loadNotifications();
        try { await rawFetch('/api/notifications/read-all', { method: 'POST', body: '{}' }); } catch (e) {}
        const badge = document.getElementById('notifBadge');
        if (badge) badge.style.display = 'none';
      }
    };
    renderStatus();
    loadVerse();
    loadNotifications();
  }

  function injectLoginUI() {
    const box = document.querySelector('.login-box');
    if (!box || document.getElementById('offlineEnterBtn')) return;
    const me = cacheGet('/api/me');
    if (me && me.user) {
      const btn = el('<button class="btn secondary" id="offlineEnterBtn" style="width:100%;margin-top:8px;">الدخول بدون نت (آخر حساب دخل من الجهاز ده)</button>');
      btn.onclick = () => { location.href = '/dashboard.html'; };
      box.appendChild(btn);
    }
    const install = el('<button class="btn secondary" id="installBtnLogin" style="width:100%;margin-top:8px;display:none">📲 ثبّت التطبيق على الموبايل</button>');
    install.onclick = async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      await deferredInstall.userChoice;
      deferredInstall = null;
      install.style.display = 'none';
    };
    box.appendChild(install);
  }

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredInstall = e;
    ['installBtn', 'installBtnLogin'].forEach(id => {
      const b = document.getElementById(id);
      if (b) b.style.display = '';
    });
  });
  window.addEventListener('online', () => { renderStatus(); syncQueue(); });
  window.addEventListener('offline', renderStatus);
  setInterval(() => { if (navigator.onLine) syncQueue(); }, 60000);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    injectDashboardUI();
    injectLoginUI();
    renderStatus();
    if (navigator.onLine) syncQueue();
  });

  window.MakhdoomOffline = { api, syncQueue, pendingCount: () => getQueue().length, clearSessionCache: () => { const c = getCache(); delete c['/api/me']; setCache(c); } };
})();
