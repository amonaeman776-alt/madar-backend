const express = require('express');
const cors = require('cors');
const Database = require('better-sqlite3');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json());

// تهيئة قاعدة البيانات SQLite (بدون أسماء أو إحداثيات GPS)
const db = new Database('madar.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    message TEXT,
    smsMessage TEXT,
    whatsappMessage TEXT,
    createdAt TEXT,
    updatedAt TEXT,
    deletedAt TEXT
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    tentNumber TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT DEFAULT 'open',
    createdAt TEXT,
    updatedAt TEXT,
    deletedAt TEXT
  );

  CREATE TABLE IF NOT EXISTS priority (
    id TEXT PRIMARY KEY,
    tentNumber TEXT NOT NULL,
    elderly INTEGER DEFAULT 0,
    sick INTEGER DEFAULT 0,
    children INTEGER DEFAULT 0,
    disabled INTEGER DEFAULT 0,
    checkinStatus TEXT DEFAULT 'not_checked',
    updatedAt TEXT,
    deletedAt TEXT
  );
`);

// ترقية آمنة للقواعد القديمة إذا كان عمود deletedAt غير موجود
function ensureDeletedAtColumn(tableName) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const hasDeletedAt = columns.some((col) => col.name === 'deletedAt');
  if (!hasDeletedAt) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN deletedAt TEXT`);
  }
}

ensureDeletedAtColumn('alerts');
ensureDeletedAtColumn('reports');
ensureDeletedAtColumn('priority');

function toIsoOrNull(value) {
  if (!value) return null;
  const str = String(value).trim();
  return str ? str : null;
}

function toTimestamp(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? t : 0;
}

// نقطة فحص السيرفر
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'madar-backend' });
});

// سحب كل البيانات من السيرفر (بما فيها السجلات المحذوفة deletedAt للمزامنة)
app.get('/api/sync', (req, res) => {
  const alerts = db.prepare('SELECT * FROM alerts').all();
  const reports = db.prepare('SELECT * FROM reports').all();
  const priority = db.prepare('SELECT * FROM priority').all();
  res.json({ alerts, reports, priority });
});

// نقاط حذف مباشرة (تعمل كـ soft delete عبر deletedAt)
function softDeleteById(tableName, id, res) {
  const now = new Date().toISOString();
  const existing = db.prepare(`SELECT id FROM ${tableName} WHERE id = ?`).get(id);
  if (!existing) {
    return res.status(404).json({ error: 'not_found' });
  }
  db.prepare(
    `UPDATE ${tableName} SET deletedAt = ?, updatedAt = ? WHERE id = ?`
  ).run(now, now, id);
  return res.json({ status: 'deleted', id, deletedAt: now });
}

app.delete('/api/alerts/:id', (req, res) => softDeleteById('alerts', req.params.id, res));
app.delete('/api/reports/:id', (req, res) => softDeleteById('reports', req.params.id, res));
app.delete('/api/priority/:id', (req, res) => softDeleteById('priority', req.params.id, res));

// رفع ومزامنة البيانات من التطبيق للسيرفر مع احترام الأحدث (LWW + deletedAt)
app.post('/api/sync', (req, res) => {
  const { alerts = [], reports = [], priority = [] } = req.body || {};
  const now = new Date().toISOString();

  const getAlert = db.prepare('SELECT * FROM alerts WHERE id = ?');
  const getReport = db.prepare('SELECT * FROM reports WHERE id = ?');
  const getPriority = db.prepare('SELECT * FROM priority WHERE id = ?');

  const upsertAlert = db.prepare(`
    INSERT INTO alerts (id, message, smsMessage, whatsappMessage, createdAt, updatedAt, deletedAt)
    VALUES (@id, @message, @smsMessage, @whatsappMessage, @createdAt, @updatedAt, @deletedAt)
    ON CONFLICT(id) DO UPDATE SET
      message = excluded.message,
      smsMessage = excluded.smsMessage,
      whatsappMessage = excluded.whatsappMessage,
      updatedAt = excluded.updatedAt,
      deletedAt = excluded.deletedAt
  `);

  const upsertReport = db.prepare(`
    INSERT INTO reports (id, tentNumber, type, status, createdAt, updatedAt, deletedAt)
    VALUES (@id, @tentNumber, @type, @status, @createdAt, @updatedAt, @deletedAt)
    ON CONFLICT(id) DO UPDATE SET
      tentNumber = excluded.tentNumber,
      type = excluded.type,
      status = excluded.status,
      updatedAt = excluded.updatedAt,
      deletedAt = excluded.deletedAt
  `);

  const upsertPriority = db.prepare(`
    INSERT INTO priority (id, tentNumber, elderly, sick, children, disabled, checkinStatus, updatedAt, deletedAt)
    VALUES (@id, @tentNumber, @elderly, @sick, @children, @disabled, @checkinStatus, @updatedAt, @deletedAt)
    ON CONFLICT(id) DO UPDATE SET
      tentNumber = excluded.tentNumber,
      elderly = excluded.elderly,
      sick = excluded.sick,
      children = excluded.children,
      disabled = excluded.disabled,
      checkinStatus = excluded.checkinStatus,
      updatedAt = excluded.updatedAt,
      deletedAt = excluded.deletedAt
  `);

  const syncTransaction = db.transaction(() => {
    for (const a of alerts) {
      if (!a?.id) continue;
      const id = String(a.id);
      const existing = getAlert.get(id);
      const incomingUpdatedAt = a.updatedAt || a.updated_at || now;
      const incomingDeletedAt = toIsoOrNull(a.deletedAt ?? a.deleted_at);

      if (existing) {
        const existingTs = toTimestamp(existing.updatedAt);
        const incomingTs = toTimestamp(incomingUpdatedAt);
        // تجاهل التحديثات الأقدم من نسخة السيرفر
        if (incomingTs < existingTs) continue;
        // إذا كان السجل محذوفاً على السيرفر والقادم لا يحمل deletedAt وهو أقدم أو مساوٍ، نحافظ على الحذف
        if (existing.deletedAt && !incomingDeletedAt && incomingTs <= existingTs) continue;
      }

      upsertAlert.run({
        id,
        message: a.message || a.text || existing?.message || '',
        smsMessage: a.smsMessage ?? existing?.smsMessage ?? '',
        whatsappMessage: a.whatsappMessage ?? existing?.whatsappMessage ?? '',
        createdAt: a.createdAt || a.created_at || existing?.createdAt || now,
        updatedAt: incomingUpdatedAt,
        deletedAt: incomingDeletedAt,
      });
    }

    for (const r of reports) {
      if (!r?.id) continue;
      const id = String(r.id);
      const existing = getReport.get(id);
      const incomingUpdatedAt = r.updatedAt || r.updated_at || now;
      const incomingDeletedAt = toIsoOrNull(r.deletedAt ?? r.deleted_at);

      if (existing) {
        const existingTs = toTimestamp(existing.updatedAt);
        const incomingTs = toTimestamp(incomingUpdatedAt);
        if (incomingTs < existingTs) continue;
        if (existing.deletedAt && !incomingDeletedAt && incomingTs <= existingTs) continue;
      }

      const tentValue =
        r.tentNumber ?? r.tent ?? r.tentNo ?? r.tent_number ?? r.tent_no ?? existing?.tentNumber ?? '';

      upsertReport.run({
        id,
        tentNumber: String(tentValue),
        type: String(r.type ?? r.reportType ?? existing?.type ?? 'other'),
        status: r.status || existing?.status || 'open',
        createdAt: r.createdAt || r.created_at || existing?.createdAt || now,
        updatedAt: incomingUpdatedAt,
        deletedAt: incomingDeletedAt,
      });
    }

    for (const p of priority) {
      if (!p?.id) continue;
      const id = String(p.id);
      const existing = getPriority.get(id);
      const incomingUpdatedAt = p.updatedAt || p.updated_at || now;
      const incomingDeletedAt = toIsoOrNull(p.deletedAt ?? p.deleted_at);

      if (existing) {
        const existingTs = toTimestamp(existing.updatedAt);
        const incomingTs = toTimestamp(incomingUpdatedAt);
        if (incomingTs < existingTs) continue;
        if (existing.deletedAt && !incomingDeletedAt && incomingTs <= existingTs) continue;
      }

      const tentValue =
        p.tentNumber ?? p.tent ?? p.tentNo ?? p.tent_number ?? p.tent_no ?? existing?.tentNumber ?? '';

      upsertPriority.run({
        id,
        tentNumber: String(tentValue),
        elderly: Number(p.elderly ?? existing?.elderly ?? 0),
        sick: Number(p.sick ?? existing?.sick ?? 0),
        children: Number(p.children ?? existing?.children ?? 0),
        disabled: Number(p.disabled ?? existing?.disabled ?? 0),
        checkinStatus: p.checkinStatus || p.checkInStatus || existing?.checkinStatus || 'not_checked',
        updatedAt: incomingUpdatedAt,
        deletedAt: incomingDeletedAt,
      });
    }
  });

  syncTransaction();
  res.json({
    status: 'synced',
    counts: {
      alerts: alerts.length,
      reports: reports.length,
      priority: priority.length,
    },
  });
});

app.listen(PORT, () => {
  console.log(`Madar backend running on http://localhost:${PORT}`);
});
