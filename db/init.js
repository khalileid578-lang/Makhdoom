// إنشاء الجداول وزرع حساب أدمن افتراضي (يعمل مع Turso أو الملف المحلي)
// exported كـ ensureSchema عشان يتنادى تلقائيًا من السيرفر عند كل تشغيل (مفيد جدًا مع Vercel)
const bcrypt = require('bcryptjs');
const client = require('./client');

async function ensureSchema() {
  await client.executeMultiple(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','amin_khedma','khadem')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      age INTEGER,
      phone TEXT,
      birth_date TEXT,
      group_name TEXT,
      assigned_khadem_id INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (assigned_khadem_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      present INTEGER NOT NULL,
      recorded_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(member_id, date),
      FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE,
      FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      endpoint TEXT UNIQUE NOT NULL,
      subscription_json TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      type TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      url TEXT,
      dedupe_key TEXT,
      read_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS servant_attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      khadem_id INTEGER NOT NULL,
      date TEXT NOT NULL,
      present INTEGER NOT NULL,
      recorded_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(khadem_id, date),
      FOREIGN KEY (khadem_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  const countRes = await client.execute('SELECT COUNT(*) c FROM users');
  const count = Number(countRes.rows[0].c);

  if (count === 0) {
    const hash = bcrypt.hashSync('admin123', 10);
    await client.execute({
      sql: 'INSERT INTO users (username, password_hash, name, role) VALUES (?,?,?,?)',
      args: ['admin', hash, 'المدير العام', 'admin']
    });
  }

  // ترقيات آمنة على جداول موجودة بالفعل (بتتجاهل الخطأ لو العمود موجود أصلاً)
  const migrations = [
    "ALTER TABLE users ADD COLUMN group_name TEXT",
    "ALTER TABLE members ADD COLUMN address TEXT",
    "ALTER TABLE members ADD COLUMN guardian_phone TEXT",
    "ALTER TABLE members ADD COLUMN facebook_link TEXT",
    "ALTER TABLE attendance ADD COLUMN reason TEXT",
    "ALTER TABLE servant_attendance ADD COLUMN reason TEXT",
    "ALTER TABLE users ADD COLUMN telegram_chat_id TEXT",
    "ALTER TABLE users ADD COLUMN telegram_code TEXT",
    "ALTER TABLE members ADD COLUMN assigned_khadem_id INTEGER"
  ];
  for (const sql of migrations) {
    try { await client.execute(sql); } catch (e) { /* العمود موجود بالفعل، تجاهل */ }
  }

  // فهارس جداول الإشعارات الجديدة فقط (لا تمس أي جدول أو بيانات موجودة)
  const indexes = [
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_app_notifications_dedupe ON app_notifications(user_id, dedupe_key)",
    "CREATE INDEX IF NOT EXISTS idx_app_notifications_user ON app_notifications(user_id, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)"
  ];
  for (const sql of indexes) {
    try { await client.execute(sql); } catch (e) { /* تجاهل */ }
  }

  return count;
}

module.exports = { ensureSchema };

// لو الملف اتشغل مباشرة (node db/init.js) وليس عن طريق require
if (require.main === module) {
  ensureSchema()
    .then(count => {
      if (count === 0) {
        console.log('تم إنشاء حساب الأدمن الافتراضي:');
        console.log('  اسم المستخدم: admin');
        console.log('  كلمة المرور:  admin123');
        console.log('غيّر كلمة المرور فورًا بعد أول دخول من صفحة إدارة المستخدمين.');
      } else {
        console.log('قاعدة البيانات موجودة بالفعل. عدد المستخدمين الحالي: ' + count);
      }
      process.exit(0);
    })
    .catch(err => { console.error('حصل خطأ أثناء الإعداد:', err); process.exit(1); });
}

