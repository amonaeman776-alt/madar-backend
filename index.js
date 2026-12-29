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
    updatedAt TEXT
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    tentNumber TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT DEFAULT 'open',
    createdAt TEXT,
    updatedAt TEXT
  );

  CREATE TABLE IF NOT EXISTS priority (
    id TEXT PRIMARY KEY,
    tentNumber TEXT NOT NULL,
    elderly INTEGER DEFAULT 0,
    sick INTEGER DEFAULT 0,
    children INTEGER DEFAULT 0,
    disabled INTEGER DEFAULT 0,
    checkinStatus TEXT DEFAULT 'not_checked',
    updatedAt TEXT
  );
`);

// نقطة فحص السيرفر
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'madar-backend' });
});

// سحب كل البيانات من السيرفر
app.get('/api/sync', (req, res) => {
  const alerts = db.prepare('SELECT * FROM alerts').all();
  const reports = db.prepare('SELECT * FROM reports').all();
  const priority = db.prepare('SELECT * FROM priority').all();
  res.json({ alerts, reports, priority });
});

// رفع ومزامنة البيانات من التطبيق للسيرفر
app.post('/api/sync', (req, res) => {
  const { alerts = [], reports = [], priority = [] } = req.body || {};

  const upsertAlert = db.prepare(`
    INSERT INTO alerts (id, message, smsMessage, whatsappMessage, createdAt, updatedAt)
    VALUES (@id, @message, @smsMessage, @whatsappMessage, @createdAt, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      message = excluded.message,
      smsMessage = excluded.smsMessage,
      whatsappMessage = excluded.whatsappMessage,
      updatedAt = excluded.updatedAt
  `);

  const upsertReport = db.prepare(`
    INSERT INTO reports (id, tentNumber, type, status, createdAt, updatedAt)
    VALUES (@id, @tentNumber, @type, @status, @createdAt, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      tentNumber = excluded.tentNumber,
      type = excluded.type,
      status = excluded.status,
      updatedAt = excluded.updatedAt
  `);

  const upsertPriority = db.prepare(`
    INSERT INTO priority (id, tentNumber, elderly, sick, children, disabled, checkinStatus, updatedAt)
    VALUES (@id, @tentNumber, @elderly, @sick, @children, @disabled, @checkinStatus, @updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      tentNumber = excluded.tentNumber,
      elderly = excluded.elderly,
      sick = excluded.sick,
      children = excluded.children,
      disabled = excluded.disabled,
      checkinStatus = excluded.checkinStatus,
      updatedAt = excluded.updatedAt
  `);

  const syncTransaction = db.transaction(() => {
    for (const a of alerts) {
      upsertAlert.run({
        id: String(a.id),
        message: a.message || a.text || '',
        smsMessage: a.smsMessage || '',
        whatsappMessage: a.whatsappMessage || '',
        createdAt: a.createdAt || new Date().toISOString(),
        updatedAt: a.updatedAt || new Date().toISOString(),
      });
    }
    for (const r of reports) {
      const tentValue =
        r.tentNumber ?? r.tent ?? r.tentNo ?? r.tent_number ?? r.tent_no ?? '';
      upsertReport.run({
        id: String(r.id),
        tentNumber: String(tentValue),
        type: String(r.type ?? r.reportType ?? 'other'),
        status: r.status || 'open',
        createdAt: r.createdAt || new Date().toISOString(),
        updatedAt: r.updatedAt || new Date().toISOString(),
      });
    }
    for (const p of priority) {
      const tentValue =
        p.tentNumber ?? p.tent ?? p.tentNo ?? p.tent_number ?? p.tent_no ?? '';
      upsertPriority.run({
        id: String(p.id),
        tentNumber: String(tentValue),
        elderly: Number(p.elderly || 0),
        sick: Number(p.sick || 0),
        children: Number(p.children || 0),
        disabled: Number(p.disabled || 0),
        checkinStatus: p.checkinStatus || p.checkInStatus || 'not_checked',
        updatedAt: p.updatedAt || new Date().toISOString(),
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
