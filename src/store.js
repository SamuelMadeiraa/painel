// Persistencia do painel: chats e mensagens de todas as sessoes numa base so.
// Usa o SQLite embutido do Node (node:sqlite) para nao depender de compilacao nativa.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const DATA_DIR = process.env.DATA_DIR || './data';
mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(join(DATA_DIR, 'panel.db'));

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS chats (
    session  TEXT NOT NULL,
    jid      TEXT NOT NULL,
    name     TEXT,
    last_ts  INTEGER NOT NULL DEFAULT 0,
    preview  TEXT,
    unread   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session, jid)
  );

  CREATE TABLE IF NOT EXISTS messages (
    session  TEXT NOT NULL,
    jid      TEXT NOT NULL,
    id       TEXT NOT NULL,
    from_me  INTEGER NOT NULL,
    author   TEXT,
    ts       INTEGER NOT NULL,
    type     TEXT NOT NULL DEFAULT 'text',
    body     TEXT,
    PRIMARY KEY (session, id)
  );

  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages (session, jid, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_chats_recent  ON chats (session, last_ts DESC);
`);

const stmt = {
  upsertChat: db.prepare(`
    INSERT INTO chats (session, jid, name, last_ts, preview, unread)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (session, jid) DO UPDATE SET
      name    = COALESCE(excluded.name, chats.name),
      last_ts = MAX(excluded.last_ts, chats.last_ts),
      preview = CASE WHEN excluded.last_ts >= chats.last_ts THEN excluded.preview ELSE chats.preview END,
      unread  = chats.unread + excluded.unread
  `),
  renameChat: db.prepare(`
    INSERT INTO chats (session, jid, name) VALUES (?, ?, ?)
    ON CONFLICT (session, jid) DO UPDATE SET name = excluded.name
  `),
  clearUnread: db.prepare('UPDATE chats SET unread = 0 WHERE session = ? AND jid = ?'),
  insertMessage: db.prepare(`
    INSERT OR IGNORE INTO messages (session, jid, id, from_me, author, ts, type, body)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `),
  listChats: db.prepare(`
    SELECT jid, name, last_ts AS lastTs, preview, unread
    FROM chats WHERE session = ?
    ORDER BY last_ts DESC LIMIT ?
  `),
  listMessages: db.prepare(`
    SELECT id, jid, from_me AS fromMe, author, ts, type, body
    FROM messages WHERE session = ? AND jid = ?
    ORDER BY ts DESC LIMIT ?
  `),
  getChat: db.prepare('SELECT jid, name, last_ts AS lastTs, preview, unread FROM chats WHERE session = ? AND jid = ?'),
  dropSession: db.prepare('DELETE FROM chats WHERE session = ?'),
  dropSessionMsgs: db.prepare('DELETE FROM messages WHERE session = ?'),
};

export const store = {
  /** Grava a mensagem e atualiza o resumo do chat. Retorna o chat atualizado. */
  saveMessage(session, msg) {
    stmt.insertMessage.run(
      session, msg.jid, msg.id, msg.fromMe ? 1 : 0,
      msg.author ?? null, msg.ts, msg.type, msg.body ?? null,
    );
    stmt.upsertChat.run(
      session, msg.jid, msg.chatName ?? null, msg.ts,
      msg.body?.slice(0, 120) ?? `[${msg.type}]`,
      msg.fromMe ? 0 : 1,
    );
    return stmt.getChat.get(session, msg.jid);
  },

  renameChat(session, jid, name) {
    if (name) stmt.renameChat.run(session, jid, name);
  },

  markRead(session, jid) {
    stmt.clearUnread.run(session, jid);
  },

  chats(session, limit = 200) {
    return stmt.listChats.all(session, limit);
  },

  messages(session, jid, limit = 80) {
    return stmt.listMessages.all(session, jid, limit).reverse();
  },

  forget(session) {
    stmt.dropSessionMsgs.run(session);
    stmt.dropSession.run(session);
  },
};
