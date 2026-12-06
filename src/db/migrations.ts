/** MIGRATIONS[i] upgrades the schema from version i to version i + 1. Never edit a shipped entry; append. */
export const MIGRATIONS: string[] = [
  `CREATE TABLE processed_updates (
     update_id INTEGER PRIMARY KEY,
     received_at INTEGER NOT NULL,
     replied_at INTEGER,
     sent_chunks INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     chat_id INTEGER NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
     text TEXT NOT NULL, -- plain text as the person saw it (model history)
     html TEXT,          -- assistant only: exact Telegram HTML, for re-sending
     update_id INTEGER,
     created_at INTEGER NOT NULL,
     UNIQUE (update_id, role)
   );
   CREATE INDEX messages_chat ON messages (chat_id, id);`,
  // v2: settings, usage, memory, history search, summaries, saved turn runs, pending button interactions
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE usage_daily (
     day TEXT NOT NULL,
     provider TEXT NOT NULL,
     calls INTEGER NOT NULL DEFAULT 0,
     failures INTEGER NOT NULL DEFAULT 0,
     warned INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, provider)
   );
   CREATE TABLE memories (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     scope TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('fact', 'preference')),
     text TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     superseded_by INTEGER,
     deleted_at INTEGER
   );
   CREATE VIRTUAL TABLE memories_fts USING fts5(text, content='memories', content_rowid='id');
   CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
     INSERT INTO memories_fts (rowid, text) VALUES (new.id, new.text);
   END;
   CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
     INSERT INTO memories_fts (memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
   END;
   CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
     INSERT INTO memories_fts (memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
     INSERT INTO memories_fts (rowid, text) VALUES (new.id, new.text);
   END;
   CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='id');
   CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
     INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
   END;
   CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
     INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
   END;
   CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
     INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
     INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
   END;
   INSERT INTO messages_fts (messages_fts) VALUES ('rebuild');
   CREATE TABLE summaries (
     chat_id INTEGER PRIMARY KEY,
     text TEXT NOT NULL,
     through_message_id INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE turn_runs (
     update_id INTEGER PRIMARY KEY,
     chat_id INTEGER NOT NULL,
     from_id INTEGER NOT NULL,
     messages_json TEXT NOT NULL,
     steps INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'deferred', 'done', 'failed')),
     error_code TEXT,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE pending_interactions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     kind TEXT NOT NULL CHECK (kind IN ('approval', 'question')),
     chat_id INTEGER NOT NULL,
     from_id INTEGER NOT NULL,
     run_update_id INTEGER,
     tool_call_id TEXT,
     payload_json TEXT NOT NULL,
     payload_hash TEXT NOT NULL,
     message_id INTEGER,
     created_at INTEGER NOT NULL,
     resolved_at INTEGER,
     resolution TEXT
   );
   CREATE INDEX pending_open ON pending_interactions (chat_id, resolved_at);`,
  // v3: remember whether a failed run was out of quota, so a retried failure notice shows the same copy
  `ALTER TABLE turn_runs ADD COLUMN all_quota INTEGER NOT NULL DEFAULT 0;`,
  // v4: the single-row brand profile filled in by pack onboarding
  `CREATE TABLE brand_profile (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     story TEXT NOT NULL DEFAULT '',
     voice TEXT NOT NULL DEFAULT '',
     audience TEXT NOT NULL DEFAULT '',
     offers TEXT NOT NULL DEFAULT '',
     pillars TEXT NOT NULL DEFAULT '',
     words_use TEXT NOT NULL DEFAULT '',
     words_avoid TEXT NOT NULL DEFAULT '',
     voice_id TEXT NOT NULL DEFAULT '',
     voice_style TEXT NOT NULL DEFAULT '',
     updated_at INTEGER NOT NULL
   );`,
  // v5: tokens and calls per provider+model per UTC day
  `CREATE TABLE usage_models (
     day TEXT NOT NULL,
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     calls INTEGER NOT NULL DEFAULT 0,
     tokens INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, provider, model)
   );`,
  // v6: saved content ideas and drafts, schedulable and markable as posted
  `CREATE TABLE content_items (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     chat_id INTEGER NOT NULL,
     format TEXT NOT NULL,
     angle TEXT NOT NULL,
     pillar TEXT NOT NULL DEFAULT '',
     draft TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'idea',
     scheduled_date TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );`,
  // v7: customer records — bookings with travellers, a per-traveller document checklist, payment stages and payments
  `CREATE TABLE bookings (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     nickname TEXT NOT NULL,
     package TEXT NOT NULL,
     agreed_total INTEGER NOT NULL,
     departure_date TEXT,
     status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'cancelled')),
     notes TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE travellers (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     booking_id INTEGER NOT NULL,
     nickname TEXT NOT NULL,
     relation TEXT NOT NULL DEFAULT '',
     notes TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX travellers_booking ON travellers (booking_id, id);
   CREATE TABLE traveller_checklist (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     traveller_id INTEGER NOT NULL,
     key TEXT NOT NULL,
     label TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'missing' CHECK (status IN ('missing', 'received', 'expires')),
     due_date TEXT,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX traveller_checklist_traveller ON traveller_checklist (traveller_id, id);
   CREATE TABLE payment_stages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     booking_id INTEGER NOT NULL,
     key TEXT NOT NULL,
     label TEXT NOT NULL,
     amount INTEGER NOT NULL DEFAULT 0,
     due_date TEXT,
     days_before_departure INTEGER,
     is_override INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX payment_stages_booking ON payment_stages (booking_id, id);
   CREATE TABLE payments (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     booking_id INTEGER NOT NULL,
     amount INTEGER NOT NULL,
     date_paid TEXT NOT NULL,
     note TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX payments_booking ON payments (booking_id, id);`,
];

/**
 * Brings the schema up to date and returns the resulting version. Safe to call on every start.
 * Each step and its version bump commit together, so a failing step leaves no half-applied schema.
 */
export function runMigrations(storage: DurableObjectStorage, migrations: readonly string[] = MIGRATIONS): number {
  const sql = storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const row = sql.exec<{ version: number }>("SELECT version FROM schema_version").toArray()[0];
  let version = row?.version ?? 0;
  if (!row) sql.exec("INSERT INTO schema_version (version) VALUES (0)");
  while (version < migrations.length) {
    const next = version + 1;
    storage.transactionSync(() => {
      sql.exec(migrations[next - 1]!);
      sql.exec("UPDATE schema_version SET version = ?", next);
    });
    version = next;
  }
  return version;
}
