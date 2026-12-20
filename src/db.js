import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

// The key-pool table. IF NOT EXISTS: it may have been created ahead of migration 5 to stage keys
// on a server still running older code (see src/tools/stageKeys.js).
export const API_KEYS_DDL = `
  CREATE TABLE IF NOT EXISTS api_keys (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    provider      TEXT NOT NULL,
    label         TEXT,
    secret        TEXT NOT NULL,
    account_id    TEXT,
    enabled       INTEGER NOT NULL DEFAULT 1,
    position      INTEGER NOT NULL DEFAULT 0,
    last_ok_at    INTEGER,
    last_error    TEXT,
    last_error_at INTEGER,
    fail_count    INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_api_keys_provider ON api_keys (provider, position);
`

// Append-only list: each entry upgrades user_version by one.
export const MIGRATIONS = [
  `
  CREATE TABLE chats (
    chat_id     TEXT PRIMARY KEY,
    name        TEXT,
    is_group    INTEGER NOT NULL DEFAULT 0,
    enabled     INTEGER NOT NULL DEFAULT 0,
    mode        TEXT NOT NULL DEFAULT 'owner' CHECK (mode IN ('owner', 'all')),
    daily_cap   INTEGER NOT NULL DEFAULT 50,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE messages (
    chat_id     TEXT NOT NULL,
    msg_id      TEXT NOT NULL,
    sender_jid  TEXT,
    sender_name TEXT,
    from_me     INTEGER NOT NULL DEFAULT 0,
    is_bot      INTEGER NOT NULL DEFAULT 0,
    ts          INTEGER NOT NULL,
    text        TEXT,
    media_type  TEXT,
    media_path  TEXT,
    quoted_id   TEXT,
    raw_message TEXT,
    PRIMARY KEY (chat_id, msg_id)
  );
  CREATE INDEX idx_messages_chat_ts ON messages (chat_id, ts);
  CREATE INDEX idx_messages_ts ON messages (ts);

  CREATE TABLE ai_calls (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            INTEGER NOT NULL,
    day           TEXT NOT NULL,
    chat_id       TEXT,
    user_jid      TEXT,
    source        TEXT NOT NULL CHECK (source IN ('whatsapp', 'cron', 'web')),
    kind          TEXT NOT NULL DEFAULT 'text',
    model         TEXT,
    input_tokens  INTEGER,
    output_tokens INTEGER,
    status        TEXT NOT NULL,
    error         TEXT
  );
  CREATE INDEX idx_ai_calls_day_chat ON ai_calls (day, chat_id);

  CREATE TABLE schedules (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
    name        TEXT,
    cron        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'prompt' CHECK (kind IN ('prompt', 'message')),
    prompt      TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    last_run_at INTEGER,
    last_status TEXT,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE settings (
    key         TEXT PRIMARY KEY,
    value       TEXT,
    updated_at  INTEGER NOT NULL
  );
  `,
  // 2: per-chat trigger words and system prompt (NULL = use the global setting)
  `
  ALTER TABLE chats ADD COLUMN trigger_words TEXT;
  ALTER TABLE chats ADD COLUMN system_prompt TEXT;
  `,
  // 3: per-chat reference library (max 3 images, owner-managed) and long-term memory notes;
  // the per-chat daily cap goes from 50 to 100 (only rows still on the old default)
  `
  CREATE TABLE ref_images (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    description TEXT NOT NULL,
    path        TEXT NOT NULL,
    bytes       INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_ref_images_name ON ref_images (chat_id, name COLLATE NOCASE);

  CREATE TABLE memory_notes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT NOT NULL REFERENCES chats (chat_id) ON DELETE CASCADE,
    text        TEXT NOT NULL,
    added_by    TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX idx_memory_notes_chat ON memory_notes (chat_id);

  UPDATE chats SET daily_cap = 100 WHERE daily_cap = 50;
  UPDATE settings SET value = '100' WHERE key = 'DEFAULT_CHAT_DAILY_CAP' AND value = '50';
  `,
  // 4: labelled tiles cut out of a library collage (JSON [{ label, path, bytes, box }]),
  // and what an image call actually sent (inputs + final prompt) for debugging
  `
  ALTER TABLE ref_images ADD COLUMN tiles TEXT;
  ALTER TABLE ai_calls ADD COLUMN detail TEXT;
  `,
  // 5: rolling chat summaries, learned stickers (chat_id NULL = the starter pack), voice schedules,
  // and key pools: several keys per provider, tried in turn. The old single-key settings move
  // into api_keys (first in their list, skipped if already staged there) and are cleared.
  `
  CREATE TABLE chat_summaries (
    chat_id          TEXT PRIMARY KEY REFERENCES chats (chat_id) ON DELETE CASCADE,
    summary          TEXT NOT NULL,
    covered_until_ts INTEGER NOT NULL DEFAULT 0,
    updated_at       INTEGER NOT NULL
  );

  CREATE TABLE stickers (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id     TEXT REFERENCES chats (chat_id) ON DELETE CASCADE,
    sha         TEXT NOT NULL,
    path        TEXT,
    bytes       INTEGER NOT NULL DEFAULT 0,
    animated    INTEGER NOT NULL DEFAULT 0,
    meaning     TEXT,
    emotion     TEXT,
    use_when    TEXT,
    contexts    TEXT,
    source      TEXT NOT NULL DEFAULT 'learned' CHECK (source IN ('learned', 'starter')),
    seen_count  INTEGER NOT NULL DEFAULT 1,
    sent_count  INTEGER NOT NULL DEFAULT 0,
    last_seen   INTEGER,
    last_sent   INTEGER,
    created_at  INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_stickers_chat_sha ON stickers (COALESCE(chat_id, ''), sha);

  ALTER TABLE schedules ADD COLUMN as_voice INTEGER NOT NULL DEFAULT 0;

  ${API_KEYS_DDL}

  INSERT INTO api_keys (provider, label, secret, position, created_at)
    SELECT 'gemini', 'Key from settings', TRIM(value), -1, CAST(strftime('%s', 'now') AS INTEGER) FROM settings
    WHERE key = 'GEMINI_API_KEY' AND TRIM(COALESCE(value, '')) <> ''
      AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.provider = 'gemini' AND k.secret = TRIM(settings.value));
  INSERT INTO api_keys (provider, label, secret, account_id, position, created_at)
    SELECT 'cloudflare', 'Key from settings', TRIM(t.value), NULLIF(TRIM(COALESCE(a.value, '')), ''), 0, CAST(strftime('%s', 'now') AS INTEGER)
    FROM settings t LEFT JOIN settings a ON a.key = 'CLOUDFLARE_ACCOUNT_ID'
    WHERE t.key = 'CLOUDFLARE_API_TOKEN' AND TRIM(COALESCE(t.value, '')) <> ''
      AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.provider = 'cloudflare' AND k.secret = TRIM(t.value));
  INSERT INTO api_keys (provider, label, secret, account_id, position, created_at)
    SELECT 'cloudflare_edit', 'Key from settings', TRIM(t.value), NULLIF(TRIM(COALESCE(a.value, '')), ''), 0, CAST(strftime('%s', 'now') AS INTEGER)
    FROM settings t LEFT JOIN settings a ON a.key = 'CLOUDFLARE_EDIT_ACCOUNT_ID'
    WHERE t.key = 'CLOUDFLARE_EDIT_API_TOKEN' AND TRIM(COALESCE(t.value, '')) <> ''
      AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.provider = 'cloudflare_edit' AND k.secret = TRIM(t.value));
  INSERT INTO api_keys (provider, label, secret, position, created_at)
    SELECT 'pollinations', 'Key from settings', TRIM(value), 0, CAST(strftime('%s', 'now') AS INTEGER) FROM settings
    WHERE key = 'POLLINATIONS_API_KEY' AND TRIM(COALESCE(value, '')) <> ''
      AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.provider = 'pollinations' AND k.secret = TRIM(settings.value));
  DELETE FROM settings WHERE key IN ('GEMINI_API_KEY', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_EDIT_ACCOUNT_ID', 'CLOUDFLARE_EDIT_API_TOKEN', 'POLLINATIONS_API_KEY');
  `,
]

let db

/** Open (or create) the database and run pending migrations. Pass ':memory:' in tests. */
export function initDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
  db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  db.pragma('journal_size_limit = 67108864') // the WAL file shrinks back to <= 64 MB after checkpoints
  const current = db.pragma('user_version', { simple: true })
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v])
      db.pragma(`user_version = ${v + 1}`)
    })()
  }
  return db
}

/**
 * Checkpoint the WAL, then VACUUM only if there is room for it: VACUUM writes a full copy of
 * the database into the WAL plus a temp file, so it needs about 2-3x the database size free.
 * `roomBytes` is the space left in the data/ budget. Returns true when VACUUM ran.
 */
export function compactDb(roomBytes = Infinity) {
  const d = getDb()
  d.pragma('wal_checkpoint(TRUNCATE)')
  const size = d.pragma('page_count', { simple: true }) * d.pragma('page_size', { simple: true })
  if (size * 3 > roomBytes) return false
  d.exec('VACUUM')
  d.pragma('wal_checkpoint(TRUNCATE)')
  return true
}

export function getDb() {
  if (!db) throw new Error('db not initialised')
  return db
}

export function closeDb() {
  if (db) db.close()
  db = undefined
}
