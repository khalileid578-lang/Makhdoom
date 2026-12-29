const path = require('path');
const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const db = require('./db/client');
const { ensureSchema } = require('./db/init');
const { sendTelegramMessage, telegramDeepLink, generateTelegramCode } = require('./lib/telegram');
const { dailyVerse, cairoDateString } = require('./lib/verses');
const { pushConfigured, getPushPublicKey, sendPush } = require('./lib/push');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
    if (filePath.endsWith('.webmanifest')) res.setHeader('Content-Type', 'application/manifest+json');
  }
}));

const isProd = process.env.NODE_ENV === 'production';
app.set('trust proxy', 1);

app.use(cookieSession({
  name: 'session',
  keys: [process.env.SESSION_SECRET || 'change-this-secret-in-production'],
  maxAge: 1000 * 60 * 60 * 24 * 30, // 30 يوم عشان التطبيق يفتح أوفلاين بعد أول تسجيل دخول
  sameSite: 'lax',
  secure: isProd,
  httpOnly: true
}));

// تأكيد إن الجداول موجودة والأدمن الافتراضي متزروع، مرة واحدة فقط لكل نسخة شغّالة من السيرفر
// (مهم مع الاستضافات اللي بتشتغل عند كل طلب زي Vercel، وآمن كمان مع سيرفر عادي شغّال باستمرار)
let schemaReady = null;
app.use((req, res, next) => {
  if (!schemaReady) schemaReady = ensureSchema().catch(err => { schemaReady = null; throw err; });
  schemaReady.then(() => next()).catch(next);
});

// ---------- Helpers ----------
function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'يجب تسجيل الدخول' });
  next();
}
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session.user || !roles.includes(req.session.user.role)) {
      return res.status(403).json({ error: 'لا تملك صلاحية لهذا الإجراء' });
    }
    next();
  };
}
// يلف أي دالة async عشان الأخطاء تتصرّف صح بدل ما السيرفر يقع
function ah(fn) {
  return (req, res) => fn(req, res).catch(err => {
    console.error(err);
    res.status(500).json({ error: 'خطأ داخلي في السيرفر' });
  });
}
async function run(sql, args = []) {
  return db.execute({ sql, args });
}
async function get(sql, args = []) {
  const r = await db.execute({ sql, args });
  return r.rows[0] || null;
}
async function all(sql, args = []) {
  const r = await db.execute({ sql, args });
  return r.rows;
}

// المجموعات (الفصول) الثابتة
const GROUPS = ['أولى إعدادي', 'تانية إعدادي', 'تالتة إعدادي'];

// ---------- Auth ----------
app.post('/api/login', ah(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'أدخل اسم المستخدم وكلمة المرور' });

  const user = await get('SELECT * FROM users WHERE username = ? AND active = 1', [username]);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
  }
  req.session.user = { id: user.id, username: user.username, name: user.name, role: user.role, group_name: user.group_name || null };
  res.json({ user: req.session.user });
}));

app.post('/api/logout', (req, res) => {
  req.session = null;
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ user: req.session.user }));

// ---------- Users management (admin: كل حاجة | أمين خدمة: حسابات الخدام فقط) ----------
function withTelegramLink(u) {
  return { ...u, telegram_linked: !!u.telegram_chat_id, telegram_link: telegramDeepLink(u.telegram_code) };
}

app.get('/api/users', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const myRole = req.session.user.role;
  const userOrder = " ORDER BY CASE role WHEN 'admin' THEN 1 WHEN 'amin_khedma' THEN 2 ELSE 3 END, CASE group_name WHEN 'أولى إعدادي' THEN 1 WHEN 'تانية إعدادي' THEN 2 WHEN 'تالتة إعدادي' THEN 3 ELSE 4 END, name";
  const rows = myRole === 'admin'
    ? await all('SELECT id, username, name, role, group_name, active, telegram_chat_id, telegram_code FROM users' + userOrder)
    : await all("SELECT id, username, name, role, group_name, active, telegram_chat_id, telegram_code FROM users WHERE role = 'khadem'" + userOrder);
  res.json(rows.map(withTelegramLink));
}));

app.post('/api/users', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const { username, password, name, role, group_name } = req.body || {};
  const myRole = req.session.user.role;
  if (myRole === 'amin_khedma' && role !== 'khadem') {
    return res.status(403).json({ error: 'أمين الخدمة يقدر يضيف حسابات خدام فقط' });
  }
  if (!username || !password || !name || !['admin', 'amin_khedma', 'khadem'].includes(role)) {
    return res.status(400).json({ error: 'بيانات ناقصة أو صلاحية غير معروفة' });
  }
  if (role === 'khadem' && !GROUPS.includes(group_name)) {
    return res.status(400).json({ error: 'اختر مجموعة (فصل) صحيحة للخادم' });
  }
  const exists = await get('SELECT id FROM users WHERE username = ?', [username]);
  if (exists) return res.status(400).json({ error: 'اسم المستخدم مستخدم بالفعل' });

  const hash = bcrypt.hashSync(password, 10);
  const tgCode = generateTelegramCode();
  const info = await run('INSERT INTO users (username, password_hash, name, role, group_name, telegram_code) VALUES (?,?,?,?,?,?)',
    [username, hash, name, role, role === 'khadem' ? group_name : null, tgCode]);
  const newUser = await get('SELECT id, username, name, role, group_name, active, telegram_chat_id, telegram_code FROM users WHERE id = ?', [Number(info.lastInsertRowid)]);
  res.json(withTelegramLink(newUser));
}));

app.put('/api/users/:id', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const id = +req.params.id;
  const myRole = req.session.user.role;
  const existing = await get('SELECT * FROM users WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'غير موجود' });
  if (myRole === 'amin_khedma' && existing.role !== 'khadem') {
    return res.status(403).json({ error: 'غير مسموح' });
  }
  const { name, role, group_name, active, password, reset_telegram } = req.body || {};
  if (myRole === 'amin_khedma' && role && role !== 'khadem') {
    return res.status(403).json({ error: 'غير مسموح' });
  }
  await run('UPDATE users SET name = COALESCE(?,name), role = COALESCE(?,role), group_name = COALESCE(?,group_name), active = COALESCE(?,active) WHERE id = ?',
    [name ?? null, role ?? null, group_name ?? null, active === undefined ? null : (active ? 1 : 0), id]);
  if (password) {
    await run('UPDATE users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(password, 10), id]);
  }
  if (reset_telegram) {
    await run('UPDATE users SET telegram_chat_id = NULL WHERE id = ?', [id]);
  }
  // كل مستخدم لازم يكون ليه كود تليجرام حتى لو اتعمل قبل إضافة الميزة دي
  let updated = await get('SELECT id, username, name, role, group_name, active, telegram_chat_id, telegram_code FROM users WHERE id = ?', [id]);
  if (!updated.telegram_code) {
    const tgCode = generateTelegramCode();
    await run('UPDATE users SET telegram_code = ? WHERE id = ?', [tgCode, id]);
    updated.telegram_code = tgCode;
  }
  res.json(withTelegramLink(updated));
}));

app.delete('/api/users/:id', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const id = +req.params.id;
  if (req.session.user.role === 'amin_khedma') {
    const existing = await get('SELECT role FROM users WHERE id = ?', [id]);
    if (!existing || existing.role !== 'khadem') return res.status(403).json({ error: 'غير مسموح' });
  }
  await run('DELETE FROM users WHERE id = ?', [id]);
  res.json({ ok: true });
}));

app.get('/api/groups', requireAuth, (req, res) => res.json(GROUPS));

// ---------- Telegram linking ----------
// تليجرام بيبعت هنا كل رسالة توصل للبوت
app.post('/api/telegram/webhook/:secret', ah(async (req, res) => {
  if (req.params.secret !== process.env.TELEGRAM_WEBHOOK_SECRET) return res.status(403).json({ error: 'غير مسموح' });
  const msg = req.body && req.body.message;
  if (!msg || !msg.text) return res.json({ ok: true });

  const chatId = msg.chat.id;
  const match = msg.text.match(/\/start\s+(\S+)/);
  if (match) {
    const code = match[1];
    const user = await get('SELECT id, name FROM users WHERE telegram_code = ?', [code]);
    if (user) {
      await run('UPDATE users SET telegram_chat_id = ? WHERE id = ?', [String(chatId), user.id]);
      await sendTelegramMessage(chatId, `تم ربط حسابك بنجاح ✅ يا ${user.name}. هتوصلك تقارير الحضور والغياب هنا كل جمعة.`);
    } else {
      await sendTelegramMessage(chatId, 'الكود ده مش معروف، تأكد من اللينك اللي استخدمته.');
    }
  } else {
    await sendTelegramMessage(chatId, 'أهلًا! استخدم اللينك اللي بعتهولك المسؤول عن الموقع عشان تربط حسابك.');
  }
  res.json({ ok: true });
}));

// ---------- Members (المخدومين) ----------
app.get('/api/members', requireAuth, ah(async (req, res) => {
  const { role, group_name } = req.session.user;
  const base = `SELECT m.*, u.name AS khadem_name FROM members m
    LEFT JOIN users u ON u.id = m.assigned_khadem_id WHERE m.active = 1`;
  const order = " ORDER BY CASE m.group_name WHEN 'أولى إعدادي' THEN 1 WHEN 'تانية إعدادي' THEN 2 WHEN 'تالتة إعدادي' THEN 3 ELSE 4 END, (u.name IS NULL), u.name, m.name";
  const rows = role === 'khadem'
    ? await all(base + ' AND m.group_name = ?' + order, [group_name])
    : await all(base + order);
  res.json(rows);
}));

// قايمة الخدام (لاختيار الخادم المسؤول). الخادم يشوف خدام فصله بس
app.get('/api/group-khadam', requireAuth, ah(async (req, res) => {
  const { role, group_name: myGroup } = req.session.user;
  if (role === 'khadem' && !myGroup) return res.json([]);
  const group = role === 'khadem' ? myGroup : (req.query.group_name || null);
  let sql = "SELECT id, name, group_name FROM users WHERE role = 'khadem' AND active = 1";
  const args = [];
  if (group) { sql += ' AND group_name = ?'; args.push(group); }
  res.json(await all(sql + ' ORDER BY name', args));
}));

app.post('/api/members', requireAuth, requireRole('admin', 'amin_khedma', 'khadem'), ah(async (req, res) => {
  const { role, group_name: myGroup } = req.session.user;
  let { name, age, phone, birth_date, group_name, address, guardian_phone, facebook_link, assigned_khadem_id } = req.body || {};
  if (!name) return res.status(400).json({ error: 'اسم المخدوم مطلوب' });
  if (role === 'khadem') group_name = myGroup;
  else if (group_name && !GROUPS.includes(group_name)) return res.status(400).json({ error: 'مجموعة غير صحيحة' });

  let khademId = null;
  if (assigned_khadem_id) {
    const k = await get("SELECT id FROM users WHERE id = ? AND role = 'khadem' AND active = 1 AND group_name = ?", [assigned_khadem_id, group_name]);
    if (!k) return res.status(400).json({ error: 'الخادم ده مش من نفس فصل المخدوم' });
    khademId = Number(k.id);
  }

  const info = await run(`INSERT INTO members (name, age, phone, birth_date, group_name, address, guardian_phone, facebook_link, assigned_khadem_id)
    VALUES (?,?,?,?,?,?,?,?,?)`, [name, age || null, phone || null, birth_date || null, group_name || null, address || null, guardian_phone || null, facebook_link || null, khademId]);
  const created = await get('SELECT * FROM members WHERE id = ?', [Number(info.lastInsertRowid)]);
  res.json(created);
}));

app.put('/api/members/:id', requireAuth, requireRole('admin', 'amin_khedma', 'khadem'), ah(async (req, res) => {
  const id = +req.params.id;
  const { role, group_name: myGroup } = req.session.user;
  const existing = await get('SELECT * FROM members WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'غير موجود' });
  if (role === 'khadem' && existing.group_name !== myGroup) {
    return res.status(403).json({ error: 'هذا المخدوم مش في مجموعتك' });
  }
  const { name, age, phone, birth_date, group_name, address, guardian_phone, facebook_link, active, assigned_khadem_id } = req.body || {};
  const newGroup = role === 'khadem' ? myGroup : (group_name ?? existing.group_name);

  let newKhadem = existing.assigned_khadem_id ?? null;
  if (newGroup !== existing.group_name) newKhadem = null; // لو الفصل اتغيّر الخادم القديم مبقاش مناسب
  if (assigned_khadem_id !== undefined) newKhadem = assigned_khadem_id ? Number(assigned_khadem_id) : null;
  if (newKhadem) {
    const ok = await get("SELECT id FROM users WHERE id = ? AND role = 'khadem' AND active = 1 AND group_name = ?", [newKhadem, newGroup]);
    if (!ok) return res.status(400).json({ error: 'الخادم ده مش من نفس فصل المخدوم' });
  }

  await run(`UPDATE members SET
      name = COALESCE(?,name), age = COALESCE(?,age), phone = COALESCE(?,phone),
      birth_date = COALESCE(?,birth_date), group_name = ?, address = COALESCE(?,address),
      guardian_phone = COALESCE(?,guardian_phone), facebook_link = COALESCE(?,facebook_link), active = COALESCE(?,active),
      assigned_khadem_id = ?
    WHERE id = ?`,
    [name ?? null, age ?? null, phone ?? null, birth_date ?? null, newGroup, address ?? null,
      guardian_phone ?? null, facebook_link ?? null, active === undefined ? null : (active ? 1 : 0), newKhadem, id]);
  const updated = await get('SELECT * FROM members WHERE id = ?', [id]);
  res.json(updated);
}));

// ---------- حساب الاجتماعات (للصفحة الفردية ولملف النسخة الاحتياطية) ----------
// الاجتماع = أي تاريخ اتسجل فيه حضور لحد من نفس الفصل (للخدام: من الخدام). اللي معملوش له تسجيل في اجتماع بيتحسب غايب (زي التقارير)

function groupRecords(recs, key) {
  const m = new Map();
  for (const r of recs) {
    const k = Number(r[key]);
    if (!m.has(k)) m.set(k, new Map());
    m.get(k).set(r.date, { present: Number(r.present), reason: r.reason || '' });
  }
  return m;
}

function buildMeetings(allDates, recMap) {
  recMap = recMap || new Map();
  return [...allDates]
    .sort().reverse() // الأحدث فوق
    .map(d => {
      const r = recMap.get(d);
      const present = !!(r && r.present === 1);
      return { date: d, present, reason: present ? '' : (r ? r.reason : '') };
    });
}

// سجل حضور مخدوم واحد: كل الاجتماعات، حضر (true) أو ما حضرش (false)
app.get('/api/members/:id/attendance', requireAuth, ah(async (req, res) => {
  const id = +req.params.id;
  const { role, group_name: myGroup } = req.session.user;
  const m = await get(`SELECT m.id, m.name, m.group_name, u.name AS khadem_name
    FROM members m LEFT JOIN users u ON u.id = m.assigned_khadem_id WHERE m.id = ?`, [id]);
  if (!m) return res.status(404).json({ error: 'غير موجود' });
  if (role === 'khadem' && m.group_name !== myGroup) {
    return res.status(403).json({ error: 'هذا المخدوم مش في مجموعتك' });
  }
  const dates = (await all(
    'SELECT DISTINCT a.date FROM attendance a JOIN members x ON x.id = a.member_id WHERE x.group_name IS ?',
    [m.group_name])).map(r => r.date);
  const recs = groupRecords(
    await all('SELECT member_id, date, present, reason FROM attendance WHERE member_id = ?', [id]), 'member_id');
  const meetings = buildMeetings(dates, recs.get(id));
  res.json({
    name: m.name, group_name: m.group_name, khadem_name: m.khadem_name,
    total: meetings.length, present_count: meetings.filter(x => x.present).length, meetings
  });
}));

app.delete('/api/members/:id', requireAuth, requireRole('admin', 'amin_khedma', 'khadem'), ah(async (req, res) => {
  const id = +req.params.id;
  const { role, group_name: myGroup } = req.session.user;
  if (role === 'khadem') {
    const existing = await get('SELECT group_name FROM members WHERE id = ?', [id]);
    if (!existing || existing.group_name !== myGroup) return res.status(403).json({ error: 'هذا المخدوم مش في مجموعتك' });
  }
  await run('DELETE FROM members WHERE id = ?', [id]);
  res.json({ ok: true });
}));

// ---------- Attendance (حضور المخدومين) ----------
app.get('/api/attendance', requireAuth, ah(async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'حدد التاريخ' });
  const { role, group_name } = req.session.user;
  let rows;
  if (role === 'khadem') {
    rows = await all(`
      SELECT m.id member_id, m.name, a.present, a.reason
      FROM members m LEFT JOIN attendance a ON a.member_id = m.id AND a.date = ?
      WHERE m.group_name = ? AND m.active = 1 ORDER BY m.name`, [date, group_name]);
  } else {
    rows = await all(`
      SELECT m.id member_id, m.name, a.present, a.reason
      FROM members m LEFT JOIN attendance a ON a.member_id = m.id AND a.date = ?
      WHERE m.active = 1 ORDER BY m.name`, [date]);
  }
  res.json(rows);
}));

app.post('/api/attendance', requireAuth, ah(async (req, res) => {
  const { member_id, date, present, reason } = req.body || {};
  if (!member_id || !date || present === undefined) return res.status(400).json({ error: 'بيانات ناقصة' });

  if (req.session.user.role === 'khadem') {
    const m = await get('SELECT group_name FROM members WHERE id = ?', [member_id]);
    if (!m || m.group_name !== req.session.user.group_name) {
      return res.status(403).json({ error: 'هذا المخدوم مش في مجموعتك' });
    }
  }
  await run(`INSERT INTO attendance (member_id, date, present, reason, recorded_by) VALUES (?,?,?,?,?)
    ON CONFLICT(member_id, date) DO UPDATE SET present = excluded.present, reason = excluded.reason, recorded_by = excluded.recorded_by`,
    [member_id, date, present ? 1 : 0, present ? null : (reason || null), req.session.user.id]);
  res.json({ ok: true });
}));

// إلغاء تسجيل حضور يوم معين لمخدوم معين (مش بيمسح المخدوم، بيمسح بس علامة اليوم ده)
app.delete('/api/attendance', requireAuth, ah(async (req, res) => {
  const { member_id, date } = req.body || {};
  if (!member_id || !date) return res.status(400).json({ error: 'بيانات ناقصة' });
  if (req.session.user.role === 'khadem') {
    const m = await get('SELECT group_name FROM members WHERE id = ?', [member_id]);
    if (!m || m.group_name !== req.session.user.group_name) {
      return res.status(403).json({ error: 'هذا المخدوم مش في مجموعتك' });
    }
  }
  await run('DELETE FROM attendance WHERE member_id = ? AND date = ?', [member_id, date]);
  res.json({ ok: true });
}));

// ---------- Servant attendance (حضور الخدام) ----------
app.get('/api/servant-attendance', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'حدد التاريخ' });
  const rows = await all(`
    SELECT u.id khadem_id, u.name || ' — ' || COALESCE(u.group_name, '') AS name, sa.present, sa.reason
    FROM users u LEFT JOIN servant_attendance sa ON sa.khadem_id = u.id AND sa.date = ?
    WHERE u.role = 'khadem' AND u.active = 1
    ORDER BY CASE u.group_name WHEN 'أولى إعدادي' THEN 1 WHEN 'تانية إعدادي' THEN 2 WHEN 'تالتة إعدادي' THEN 3 ELSE 4 END, u.name`, [date]);
  res.json(rows);
}));

// تقرير حضور الخدام (أدمن وأمين خدمة فقط) - مع فلتر بالفصل
app.get('/api/reports/servants-attendance', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const { from, to, group_name } = req.query;

  let totalSql = "SELECT COUNT(*) c FROM users WHERE role='khadem' AND active = 1";
  const totalArgs = [];
  if (group_name) { totalSql += ' AND group_name = ?'; totalArgs.push(group_name); }
  const totalRow = await get(totalSql, totalArgs);
  const totalKhadam = Number(totalRow.c);

  let sql = `
    SELECT sa.date, SUM(CASE WHEN sa.present = 1 THEN 1 ELSE 0 END) AS present_count
    FROM servant_attendance sa JOIN users u ON u.id = sa.khadem_id
    WHERE sa.date BETWEEN COALESCE(?, '0000-01-01') AND COALESCE(?, '9999-12-31')`;
  const args = [from || null, to || null];
  if (group_name) { sql += ' AND u.group_name = ?'; args.push(group_name); }
  sql += ' GROUP BY sa.date ORDER BY sa.date DESC';
  const rows = await all(sql, args);
  res.json(rows.map(r => ({
    date: r.date,
    present_count: Number(r.present_count),
    absent_count: Math.max(totalKhadam - Number(r.present_count), 0)
  })));
}));

app.post('/api/servant-attendance', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const { khadem_id, date, present, reason } = req.body || {};
  if (!khadem_id || !date || present === undefined) return res.status(400).json({ error: 'بيانات ناقصة' });
  await run(`INSERT INTO servant_attendance (khadem_id, date, present, reason, recorded_by) VALUES (?,?,?,?,?)
    ON CONFLICT(khadem_id, date) DO UPDATE SET present = excluded.present, reason = excluded.reason, recorded_by = excluded.recorded_by`,
    [khadem_id, date, present ? 1 : 0, present ? null : (reason || null), req.session.user.id]);
  res.json({ ok: true });
}));

// إلغاء تسجيل حضور يوم معين لخادم معين (مش بيمسح الخادم، بيمسح بس علامة اليوم ده)
app.delete('/api/servant-attendance', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const { khadem_id, date } = req.body || {};
  if (!khadem_id || !date) return res.status(400).json({ error: 'بيانات ناقصة' });
  await run('DELETE FROM servant_attendance WHERE khadem_id = ? AND date = ?', [khadem_id, date]);
  res.json({ ok: true });
}));

// ---------- Alerts (تنبيه غياب) ----------
app.get('/api/alerts/latest', requireAuth, ah(async (req, res) => {
  const lastDateRow = await get('SELECT MAX(date) d FROM attendance');
  const lastDate = lastDateRow && lastDateRow.d;
  if (!lastDate) return res.json({ date: null, absentMembers: [], absentServants: [] });

  const { role, group_name } = req.session.user;
  // أي مخدوم/خادم معملوش له حضور أو غياب في اليوم ده يتحسب غايب تلقائي (present IS NULL)
  let absentMembers;
  if (role === 'khadem') {
    absentMembers = await all(`
      SELECT m.name FROM members m LEFT JOIN attendance a ON a.member_id = m.id AND a.date = ?
      WHERE m.active = 1 AND m.group_name = ? AND (a.present IS NULL OR a.present = 0)`, [lastDate, group_name]);
  } else {
    absentMembers = await all(`
      SELECT m.name FROM members m LEFT JOIN attendance a ON a.member_id = m.id AND a.date = ?
      WHERE m.active = 1 AND (a.present IS NULL OR a.present = 0)`, [lastDate]);
  }
  let absentServants = [];
  if (role === 'admin' || role === 'amin_khedma') {
    absentServants = await all(`
      SELECT u.name FROM users u LEFT JOIN servant_attendance sa ON sa.khadem_id = u.id AND sa.date = ?
      WHERE u.role = 'khadem' AND u.active = 1 AND (sa.present IS NULL OR sa.present = 0)`, [lastDate]);
  }
  res.json({
    date: lastDate,
    absentMembers: absentMembers.map(r => r.name),
    absentServants: absentServants.map(r => r.name)
  });
}));

// ---------- Reports ----------
// أدمن وأمين خدمة: أي فصل (أو الكل). خادم: فصله بس تلقائيًا
app.get('/api/reports/attendance', requireAuth, ah(async (req, res) => {
  const { from, to } = req.query;
  const { role, group_name } = req.session.user;
  let group = req.query.group_name || null;
  if (role === 'khadem') group = group_name; // الخادم يشوف فصله بس مهما بعت

  // إجمالي عدد المخدومين النشطين في النطاق المطلوب، عشان نحسب غياب أي حد معملوش حضور تلقائي
  let totalSql = 'SELECT COUNT(*) c FROM members WHERE active = 1';
  const totalArgs = [];
  if (group) { totalSql += ' AND group_name = ?'; totalArgs.push(group); }
  const totalRow = await get(totalSql, totalArgs);
  const totalMembers = Number(totalRow.c);

  let sql = `
    SELECT a.date, SUM(CASE WHEN a.present = 1 THEN 1 ELSE 0 END) as present_count
    FROM attendance a JOIN members m ON m.id = a.member_id
    WHERE a.date BETWEEN COALESCE(?, '0000-01-01') AND COALESCE(?, '9999-12-31')`;
  const args = [from || null, to || null];
  if (group) { sql += ' AND m.group_name = ?'; args.push(group); }
  sql += ' GROUP BY a.date ORDER BY a.date DESC';

  const rows = await all(sql, args);
  res.json(rows.map(r => ({
    date: r.date,
    present_count: Number(r.present_count),
    absent_count: Math.max(totalMembers - Number(r.present_count), 0)
  })));
}));

app.get('/api/reports/birthdays', requireAuth, requireRole('admin', 'amin_khedma'), ah(async (req, res) => {
  const month = (req.query.month || String(new Date().getMonth() + 1).padStart(2, '0')).padStart(2, '0');
  const rows = await all(`
    SELECT name, birth_date, group_name FROM members
    WHERE active = 1 AND birth_date IS NOT NULL AND strftime('%m', birth_date) = ?
    ORDER BY strftime('%d', birth_date)`, [month]);
  res.json(rows);
}));


// ---------- آية اليوم + إشعارات التطبيق (PWA) ----------
async function notifyUser(userId, { type, title, body, url, dedupeKey }) {
  // رسالة داخل التطبيق (مرة واحدة بس لكل dedupeKey) + إشعار موبايل لو مشترك
  let inserted = true;
  try {
    await run('INSERT INTO app_notifications (user_id, type, title, body, url, dedupe_key) VALUES (?,?,?,?,?,?)',
      [userId, type || null, title, body, url || '/dashboard.html', dedupeKey || null]);
  } catch (e) {
    if (String(e.message || e).includes('UNIQUE')) inserted = false;
    else throw e;
  }
  if (!inserted) return { ok: true, duplicate: true };
  const subs = await all('SELECT id, subscription_json FROM push_subscriptions WHERE user_id = ?', [userId]);
  let pushed = 0;
  for (const sub of subs) {
    let parsed;
    try { parsed = JSON.parse(sub.subscription_json); } catch (e) { continue; }
    const r = await sendPush(parsed, { title, body, url: url || '/dashboard.html' });
    if (r.ok) pushed++;
    if (r.gone) await run('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]);
  }
  return { ok: true, pushed };
}

app.get('/api/daily-verse', requireAuth, (req, res) => res.json(dailyVerse()));

app.get('/api/push/public-key', requireAuth, ah(async (req, res) => {
  // المفتاح العام فقط؛ المفتاح الخاص لا يخرج من السيرفر أبدًا
  const publicKey = await getPushPublicKey();
  res.json({ configured: !!publicKey, publicKey });
}));

app.post('/api/push/subscribe', requireAuth, ah(async (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: 'بيانات اشتراك الإشعارات ناقصة' });
  await run(`INSERT INTO push_subscriptions (user_id, endpoint, subscription_json) VALUES (?,?,?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, subscription_json = excluded.subscription_json`,
    [req.session.user.id, sub.endpoint, JSON.stringify(sub)]);
  res.json({ ok: true });
}));

app.delete('/api/push/subscribe', requireAuth, ah(async (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (endpoint) await run('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', [endpoint, req.session.user.id]);
  res.json({ ok: true });
}));

app.get('/api/notifications', requireAuth, ah(async (req, res) => {
  const rows = await all('SELECT id, type, title, body, url, read_at, created_at FROM app_notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50', [req.session.user.id]);
  const unread = rows.filter(r => !r.read_at).length;
  res.json({ notifications: rows, unread });
}));

app.post('/api/notifications/read-all', requireAuth, ah(async (req, res) => {
  await run("UPDATE app_notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL", [req.session.user.id]);
  res.json({ ok: true });
}));

// آية يومية لكل المستخدمين النشطين (Cron يومي على Vercel)
app.get('/api/cron/daily-verse', ah(async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const validAuth = authHeader === `Bearer ${process.env.CRON_SECRET}` || req.query.secret === process.env.CRON_SECRET;
  if (process.env.CRON_SECRET && !validAuth) return res.status(401).json({ error: 'غير مصرح' });
  const verse = dailyVerse();
  const title = '📖 آية اليوم';
  const body = `${verse.text}\n(${verse.reference})\n\nمتنساش تفتقد أولادك`;
  const users = await all('SELECT id, name FROM users WHERE active = 1');
  let sent = 0;
  for (const u of users) {
    const r = await notifyUser(u.id, { type: 'daily-verse', title, body, url: '/dashboard.html', dedupeKey: 'verse-' + verse.date });
    if (!r.duplicate) sent++;
  }
  res.json({ ok: true, date: verse.date, sent, pushConfigured: await pushConfigured() });
}));

// ---------- تقرير أسبوعي تلقائي عبر تليجرام (كل جمعة) ----------
function formatMembersReport(groupName, date, rows) {
  const byKhadem = new Map();
  for (const r of rows) {
    const key = r.khadem_id ? String(r.khadem_id) : 'none';
    if (!byKhadem.has(key)) byKhadem.set(key, { name: r.khadem_name || 'بدون خادم محدد', rows: [] });
    byKhadem.get(key).rows.push(r);
  }
  let text = `📋 تقرير فصل ${groupName} - ${date}`;
  for (const g of byKhadem.values()) {
    const present = g.rows.filter(r => r.present === 1);
    const absent = g.rows.filter(r => r.present !== 1);
    text += `\n\n👤 الخادم: ${g.name}`;
    text += `\n✅ الحاضرين (${present.length}):\n`;
    text += present.length ? present.map(r => `- ${r.name}`).join('\n') : '(لا يوجد)';
    text += `\n❌ الغايبين (${absent.length}):\n`;
    text += absent.length
      ? absent.map(r => `- ${r.name}` + (r.reason ? ` (السبب: ${r.reason})` : ' (بدون سبب)')).join('\n')
      : '(لا يوجد)';
  }
  return text;
}

async function classRows(date, group) {
  return all(`
    SELECT m.name, a.present, a.reason, m.assigned_khadem_id AS khadem_id, u.name AS khadem_name
    FROM members m
    LEFT JOIN attendance a ON a.member_id = m.id AND a.date = ?
    LEFT JOIN users u ON u.id = m.assigned_khadem_id
    WHERE m.group_name = ? AND m.active = 1
    ORDER BY (u.name IS NULL), u.name, m.name`, [date, group]);
}

app.get('/api/cron/weekly-report', ah(async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const validAuth = authHeader === `Bearer ${process.env.CRON_SECRET}` || req.query.secret === process.env.CRON_SECRET;
  if (process.env.CRON_SECRET && !validAuth) {
    return res.status(401).json({ error: 'غير مصرح' });
  }

  const date = new Date().toISOString().slice(0, 10);
  const results = [];

  // تقرير كل فصل لخدامه
  for (const group of GROUPS) {
    const text = formatMembersReport(group, date, await classRows(date, group));
    const khadamInGroup = await all("SELECT id, name, telegram_chat_id FROM users WHERE role='khadem' AND group_name = ? AND active = 1", [group]);
    for (const k of khadamInGroup) {
      await notifyUser(k.id, { type: 'weekly-report', title: `📋 تقرير فصل ${group} - ${date}`, body: text, url: '/dashboard.html', dedupeKey: `report-${date}-${group}` });
      if (k.telegram_chat_id) {
        await sendTelegramMessage(k.telegram_chat_id, text);
      }
      results.push({ to: k.name, group, ok: true });
    }
  }

  // تقرير حضور الخدام + تقرير كل فصل (رسالة لكل فصل) لأمناء الخدمة
  const servantsRows = await all(`
    SELECT u.name, sa.present, sa.reason
    FROM users u LEFT JOIN servant_attendance sa ON sa.khadem_id = u.id AND sa.date = ?
    WHERE u.role = 'khadem' AND u.active = 1 ORDER BY u.name`, [date]);
  const presentServants = servantsRows.filter(r => r.present === 1);
  const absentServants = servantsRows.filter(r => r.present === 0 || r.present === null);
  let servantsText = `👨‍🏫 تقرير حضور الخدام - ${date}\n\n✅ حاضرين (${presentServants.length}):\n`;
  servantsText += presentServants.length ? presentServants.map(r => `- ${r.name}`).join('\n') : '(لا يوجد)';
  servantsText += `\n\n❌ غائبين (${absentServants.length}):\n`;
  servantsText += absentServants.length
    ? absentServants.map(r => `- ${r.name}` + (r.reason ? ` (السبب: ${r.reason})` : ' (بدون سبب)')).join('\n')
    : '(لا يوجد)';

  const aminUsers = await all("SELECT id, name, telegram_chat_id FROM users WHERE role='amin_khedma' AND active = 1");
  for (const a of aminUsers) {
    await notifyUser(a.id, { type: 'weekly-report', title: `👨‍🏫 تقرير حضور الخدام - ${date}`, body: servantsText, url: '/dashboard.html', dedupeKey: `report-${date}-servants` });
    for (const g of GROUPS) {
      const groupText = formatMembersReport(g, date, await classRows(date, g));
      await notifyUser(a.id, { type: 'weekly-report', title: `📋 تقرير فصل ${g} - ${date}`, body: groupText, url: '/dashboard.html', dedupeKey: `report-${date}-${g}` });
      if (a.telegram_chat_id) await sendTelegramMessage(a.telegram_chat_id, groupText);
    }
    if (a.telegram_chat_id) await sendTelegramMessage(a.telegram_chat_id, servantsText);
    results.push({ to: a.name, type: 'amin_khedma', ok: true });
  }

  res.json({ ok: true, date, sent: results.length, results });
}));

// ---------- نسخة احتياطية قابلة للتنزيل (شيت CSV يتفتح في Excel) ----------
function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

app.get('/api/export', requireAuth, ah(async (req, res) => {
  const { role, group_name } = req.session.user;
  const today = new Date().toISOString().slice(0, 10);
  const groupsToShow = role === 'khadem' ? [group_name] : GROUPS;
  const countText = (meetings) => `${meetings.filter(x => x.present).length} من ${meetings.length}`;

  const headers = ['النوع', 'الاسم', 'المجموعة', 'السن', 'الهاتف', 'تاريخ الميلاد', 'العنوان', 'موبايل ولي الأمر', 'رابط فيسبوك', 'اسم المستخدم', 'حالة تليجرام', 'حضور الاجتماعات'];
  const rows = [headers];

  if (role !== 'khadem') {
    const khadam = await all("SELECT id, name, username, group_name, telegram_chat_id FROM users WHERE role='khadem' AND active=1 ORDER BY CASE group_name WHEN 'أولى إعدادي' THEN 1 WHEN 'تانية إعدادي' THEN 2 WHEN 'تالتة إعدادي' THEN 3 ELSE 4 END, name");
    const sDates = (await all('SELECT DISTINCT date FROM servant_attendance')).map(r => r.date);
    const sRecs = groupRecords(await all('SELECT khadem_id, date, present, reason FROM servant_attendance'), 'khadem_id');
    khadam.forEach(k => {
      const meetings = buildMeetings(sDates, sRecs.get(Number(k.id)));
      rows.push(['خادم', k.name, k.group_name || '', '', '', '', '', '', '', k.username, k.telegram_chat_id ? 'مربوط' : 'غير مربوط', countText(meetings)]);
    });

    const amins = await all("SELECT name, username, telegram_chat_id FROM users WHERE role='amin_khedma' AND active=1 ORDER BY name");
    amins.forEach(a => rows.push(['أمين خدمة', a.name, '', '', '', '', '', '', '', a.username, a.telegram_chat_id ? 'مربوط' : 'غير مربوط', '']));
  }

  for (const g of groupsToShow) {
    const members = await all('SELECT * FROM members WHERE group_name = ? AND active = 1 ORDER BY name', [g]);
    const dates = (await all('SELECT DISTINCT a.date FROM attendance a JOIN members x ON x.id = a.member_id WHERE x.group_name = ?', [g])).map(r => r.date);
    const recs = groupRecords(await all('SELECT a.member_id, a.date, a.present, a.reason FROM attendance a JOIN members x ON x.id = a.member_id WHERE x.group_name = ?', [g]), 'member_id');
    members.forEach(m => {
      const meetings = buildMeetings(dates, recs.get(Number(m.id)));
      rows.push(['مخدوم', m.name, m.group_name || '', m.age ?? '', m.phone ?? '', m.birth_date ?? '', m.address ?? '', m.guardian_phone ?? '', m.facebook_link ?? '', '', '', countText(meetings)]);
    });
  }

  const csv = rows.map(r => r.map(csvEscape).join(',')).join('\r\n');
  const content = '\uFEFF' + csv; // BOM عشان Excel يقرأ العربي صح
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="backup-${today}.csv"`);
  res.send(content);
}));

// تفاصيل يوم معين في التقرير (أسماء الحاضرين والغايبين + سبب الغياب)
app.get('/api/reports/day-details', requireAuth, ah(async (req, res) => {
  const { type, date } = req.query;
  if (!date) return res.status(400).json({ error: 'حدد التاريخ' });
  const { role, group_name: myGroup } = req.session.user;
  let group = req.query.group_name || null;
  const ORDER = "CASE %s WHEN 'أولى إعدادي' THEN 1 WHEN 'تانية إعدادي' THEN 2 WHEN 'تالتة إعدادي' THEN 3 ELSE 4 END";

  // LEFT JOIN من جدول الأشخاص نفسه، عشان أي حد معملوش حضور ولا غياب يظهر "غايب" تلقائي
  if (type === 'servants') {
    if (role !== 'admin' && role !== 'amin_khedma') return res.status(403).json({ error: 'لا تملك صلاحية لهذا الإجراء' });
    let sql = `SELECT u.name || ' — ' || COALESCE(u.group_name, '') AS name, sa.present, sa.reason
      FROM users u LEFT JOIN servant_attendance sa ON sa.khadem_id = u.id AND sa.date = ?
      WHERE u.role = 'khadem' AND u.active = 1`;
    const args = [date];
    if (group) { sql += ' AND u.group_name = ?'; args.push(group); }
    sql += ' ORDER BY ' + ORDER.replace('%s', 'u.group_name') + ', u.name';
    return res.json(await all(sql, args));
  }

  if (role === 'khadem') group = myGroup; // الخادم يشوف فصله بس
  let sql = `SELECT m.name, m.group_name, COALESCE(u.name, 'بدون خادم محدد') AS khadem_name, a.present, a.reason
    FROM members m
    LEFT JOIN attendance a ON a.member_id = m.id AND a.date = ?
    LEFT JOIN users u ON u.id = m.assigned_khadem_id
    WHERE m.active = 1`;
  const args = [date];
  if (group) { sql += ' AND m.group_name = ?'; args.push(group); }
  sql += ' ORDER BY ' + ORDER.replace('%s', 'm.group_name') + ', (u.name IS NULL), u.name, m.name';
  res.json(await all(sql, args));
}));

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => console.log(`السيرفر شغال على المنفذ ${PORT}`));
}
module.exports = app;
