import type { Database } from "better-sqlite3";

/**
 * Ordered list of migrations. Each entry runs inside its own transaction and
 * the `user_version` pragma tracks the latest applied migration index.
 */
const MIGRATIONS: Array<(db: Database) => void> = [
  // 0 — initial schema
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS employees (
        id            INTEGER PRIMARY KEY,
        name          TEXT NOT NULL DEFAULT '',
        role          TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        mcp           TEXT NOT NULL DEFAULT '[]',
        skills        TEXT NOT NULL DEFAULT '[]',
        model_id        TEXT,
        thinking_level  TEXT,
        avatar          TEXT,
        disabled      INTEGER NOT NULL DEFAULT 0
      );
    `);

    // The assistant always exists, under the reserved id 0.
    db.prepare(
      "INSERT OR IGNORE INTO employees (id, name, role, system_prompt, mcp, skills, model_id, thinking_level, avatar) " +
        "VALUES (0, 'Assistant', 'Assistant', '', '[]', '[]', NULL, NULL, NULL)",
    ).run();

    db.exec(`
      -- AUTOINCREMENT keeps ids monotonic. Renderer state keyed by chat id.
      CREATE TABLE IF NOT EXISTS chats (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        title           TEXT NOT NULL DEFAULT '',
        participants    TEXT NOT NULL DEFAULT '[]',
        unread          INTEGER NOT NULL DEFAULT 0,
        created_at      INTEGER NOT NULL DEFAULT (CAST(strftime('%s', 'now') AS INTEGER)),
        last_message_at INTEGER NOT NULL DEFAULT 0,
        from_chat_id    INTEGER,
        -- IM integration binding: which platform this conversation came from,
        -- its stable platform conversation id, and the per-conversation reply
        -- credential (e.g. the iLink context_token). All NULL for local chats.
        source          TEXT,
        source_session  TEXT,
        source_context  TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_chats_created_id
        ON chats(created_at, id);

      -- Link a group chat to the user chat that spawned it (from chat link).
      CREATE INDEX IF NOT EXISTS idx_chats_from
        ON chats(from_chat_id);

      -- One app chat per (platform, session). NULL (local) chats are exempt.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_source_session
        ON chats(source, source_session)
        WHERE source IS NOT NULL AND source_session IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_chats_source
        ON chats(source);

      CREATE TABLE IF NOT EXISTS messages (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id            INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        sender_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
        kind               TEXT NOT NULL DEFAULT 'text',
        content            TEXT NOT NULL,
        steps              TEXT,
        attachments        TEXT,
        created_at         INTEGER NOT NULL DEFAULT (CAST(strftime('%s', 'now') AS INTEGER))
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_created
        ON messages(chat_id, created_at);

      -- Full-text index over message content (external content + trigram,
      -- which supports Chinese substring search; queries need >= 3 chars).
      -- Sync triggers keep the index in lockstep with the content table;
      -- SQLite fires triggers on ON DELETE CASCADE row removal as well.
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content)
        VALUES ('delete', old.id, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content)
        VALUES ('delete', old.id, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TABLE IF NOT EXISTS sessions (
        employee_id         INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        chat_id             INTEGER NOT NULL REFERENCES chats(id)     ON DELETE CASCADE,
        session             TEXT NOT NULL,
        PRIMARY KEY (employee_id, chat_id)
      );

      -- Per-(employee, chat) read cursor, independent of whether an agent
      -- session exists there. The assistant reads task group chats from its
      -- root-chat session, so it needs a cursor in chats where it has no
      -- session row of its own.
      CREATE TABLE IF NOT EXISTS read_cursors (
        employee_id          INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        chat_id              INTEGER NOT NULL REFERENCES chats(id)     ON DELETE CASCADE,
        last_read_message_id INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (employee_id, chat_id)
      );

      CREATE TABLE IF NOT EXISTS cron_jobs (
        id           TEXT PRIMARY KEY,
        chat_id      INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        employee_id  INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        schedule     TEXT NOT NULL,
        content      TEXT NOT NULL,
        enabled      INTEGER NOT NULL DEFAULT 1,
        created_at   INTEGER NOT NULL DEFAULT (CAST(strftime('%s', 'now') AS INTEGER)),
        last_run_at  INTEGER,
        next_run_at  INTEGER
      );
    `);
  },
  // 1 — task group chats (from_chat_id IS NOT NULL) never surface their
  // `unread` counter (the chat list is root-only and group chats track reads
  // via the separate read_cursors table), so zero out any stale values left
  // behind before the write paths were guarded.
  (db) => {
    db.exec(`
      UPDATE chats SET unread = 0 WHERE from_chat_id IS NOT NULL;
    `);
  },
  // 2 — pinned conversations (sort above the rest of the chat list)
  (db) => {
    db.exec(`
      ALTER TABLE chats ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
    `);
  },
  // 3 — conversation tags. One row per (chat, tag); cascades with the chat.
  // The candidate list is derived from the distinct tags in use, so there is
  // no separate tag dictionary table.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_tags (
        chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        tag     TEXT    NOT NULL,
        PRIMARY KEY (chat_id, tag)
      );

      CREATE INDEX IF NOT EXISTS idx_chat_tags_tag
        ON chat_tags(tag);
    `);
  },
  // 4 — muted conversations: the chat still records unread, but its messages
  // raise no OS notification and no notification sound.
  (db) => {
    db.exec(`
      ALTER TABLE chats ADD COLUMN muted INTEGER NOT NULL DEFAULT 0;
    `);
  },
  // 5 — image-generation messages: the picture's lifecycle (`generating` until
  // the model answers, then `done` or `error`) and the model that produced it.
  // Both NULL for every other message kind.
  (db) => {
    db.exec(`
      ALTER TABLE messages ADD COLUMN image_status TEXT;
      ALTER TABLE messages ADD COLUMN image_model TEXT;
    `);
  },
  // 6 — startup-recovery bookkeeping: one row per chat whose last human turn
  // was never answered (the app quit / crashed / was killed mid-run). It only
  // bounds how often such a turn may be retried across restarts; the pending
  // turn itself is derived from `messages`, never stored here.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS run_recovery (
        chat_id           INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        anchor_message_id INTEGER NOT NULL,
        attempts          INTEGER NOT NULL DEFAULT 0,
        last_attempt_at   INTEGER NOT NULL
      );
    `);
  },
  // 7 — employee direct chats: a root chat the boss talks to **one employee**
  // in. The column (not a `participants` shape) is what identifies such a
  // conversation, because `participants` is an editable JSON list (see
  // `imb_add_participant`), so "only one non-assistant member" cannot tell a
  // direct chat from a conversation an employee was added to. NULL for every
  // other conversation (assistant ↔ boss chats, bridged chats, task groups).
  //
  // Deliberately **no foreign key**: like `participants`, this is not
  // FK-enforced, and a deleted employee must not silently rewrite a chat row.
  // Readers treat an id that no longer resolves as "employee unavailable".
  (db) => {
    db.exec(`
      ALTER TABLE chats ADD COLUMN direct_employee_id INTEGER;
    `);
  },
  // 8 — comments on earlier messages: a comment annotates a passage of an
  // existing message and rides along with the message that carries it (the
  // `[Comments]` block of its agent prompt). The column holds the whole
  // `{ comments: [...] }` payload — anchor + note per entry — exactly like
  // `attachments`/`steps` hold theirs, because a comment is only ever read
  // together with the message it was sent with.
  (db) => {
    db.exec(`
      ALTER TABLE messages ADD COLUMN comments TEXT;
    `);
  },
  // 9 — `notify` targets of a message: the participant ids the sender asked to
  // wake (`imb_send_message`'s `notify`). Until now that list existed only for
  // the instant of the send (it woke agents and was forgotten), so nothing could
  // report "this message went to those people". The work-status view needs it
  // after the fact, hence a stored JSON array; NULL for messages that woke
  // nobody and for every row written before this migration.
  //
  // The two partial indexes are what keep the view's snapshot query bounded: it
  // only ever scans progress cards and notifying messages, not the whole table.
  (db) => {
    db.exec(`
      ALTER TABLE messages ADD COLUMN notify TEXT;

      CREATE INDEX IF NOT EXISTS idx_messages_progress
        ON messages(id) WHERE kind = 'progress';

      CREATE INDEX IF NOT EXISTS idx_messages_notify
        ON messages(chat_id, id) WHERE notify IS NOT NULL;
    `);
  },
  // 10 — question cards and their answers: the work-status board shows "waiting for
  // the boss" on the room whose group a card reports on, which means walking the
  // `ask` rows newest-first and checking the `answer` rows that follow the card.
  // Both scans get their own partial indexes, exactly like progress cards and
  // notifying messages above, so the snapshot never touches the whole table.
  (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_ask
        ON messages(id) WHERE kind = 'ask';

      CREATE INDEX IF NOT EXISTS idx_messages_answer
        ON messages(chat_id, id) WHERE kind = 'answer';
    `);
  },
  // 11 — `interrupted` notices: the task-progress reminder decides "the boss
  // halted this group after its latest progress card" by reading the newest
  // notice per group (`db/task-groups.ts` `listLatestInterruptedByGroup`).
  // Without the partial index that walk would scan the whole message table;
  // with it only the (rare) interrupted rows are ever read.
  (db) => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_interrupted
        ON messages(id) WHERE kind = 'interrupted';
    `);
  },
  // 12 — the project folder a conversation works on (task groups get it from
  // the assistant via `imb_create_chat`). Absolute directory path, NULL for
  // chats without one; the project-level `AGENTS.md` loader reads it.
  (db) => {
    db.exec(`
      ALTER TABLE chats ADD COLUMN project_dir TEXT;
    `);
  },
  // 13 — per-employee read-aloud voice name. NULL/empty = inherit the default
  // voice stored in `app.tts.config`.
  (db) => {
    db.exec(`
      ALTER TABLE employees ADD COLUMN voice TEXT;
    `);
  },
];

export function migrate(db: Database): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let index = current; index < MIGRATIONS.length; index += 1) {
    const apply = db.transaction(() => {
      MIGRATIONS[index](db);
      db.pragma(`user_version = ${index + 1}`);
    });
    apply();
  }
}
