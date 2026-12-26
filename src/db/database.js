const Database = require('libsql');
const path = require('path');
const fs = require('fs');
const { schema, migrations } = require('./schema');
require('dotenv').config();

const backendRoot = path.resolve(__dirname, '../..');
const configuredPath = process.env.DB_PATH || './ayasofya.db';
const dbPath = path.isAbsolute(configuredPath)
  ? configuredPath
  : path.resolve(backendRoot, configuredPath);

let db;
function getDB() {
  if (!db) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    // Permanent cloud database (Turso) when configured: local file is only a
    // replica, every write goes to the cloud primary, so orders/products/
    // uploaded images survive Render restarts and redeploys.
    const syncUrl = process.env.TURSO_DATABASE_URL;
    const authToken = process.env.TURSO_AUTH_TOKEN;
    // Remote mode: every query goes to the Turso cloud primary directly,
    // so nothing depends on Render's temporary disk.
    db = syncUrl
      ? new Database(syncUrl, { authToken })
      : new Database(dbPath);
    try { db.pragma('journal_mode = WAL'); } catch (_) { /* replica mode */ }
    try { db.pragma('foreign_keys = ON'); } catch (_) { /* replica mode */ }
    // Remote libSQL rejects multi-statement exec and PRAGMAs: run one by one.
    const statements = schema
      .split(';')
      .map((s) => s.replace(/--.*$/gm, '').trim())
      .filter((s) => s && !/^PRAGMA/i.test(s));
    for (const sql of statements) db.prepare(sql).run();
    for (const sql of migrations) {
      try { db.prepare(sql).run(); } catch (_) { /* column already exists */ }
    }
  }
  return db;
}
module.exports = { getDB, dbPath, backendRoot };
