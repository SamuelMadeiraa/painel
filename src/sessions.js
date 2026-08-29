// Gerenciador multi-sessao. Cada "sessao" e um numero de WhatsApp conectado
// pelo protocolo multi-device (Baileys) -- sem navegador, sem Puppeteer.
// Por isso da para manter 7, 15, 30 numeros no mesmo processo.
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  jidNormalizedUser,
  isJidBroadcast,
  isJidStatusBroadcast,
  isJidNewsletter,
} from '@whiskeysockets/baileys';
import { store } from './store.js';

const DATA_DIR = process.env.DATA_DIR || './data';
const AUTH_DIR = join(DATA_DIR, 'auth');
mkdirSync(AUTH_DIR, { recursive: true });

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' });

/** id da sessao -> estado vivo */
const live = new Map();

export const bus = new EventEmitter();

const MAX_RETRIES = 5;

function publicState(id) {
  const s = live.get(id);
  return {
    id,
    status: s?.status ?? 'stopped',
    qr: s?.qr ?? null,
    pairingCode: s?.pairingCode ?? null,
    me: s?.me ?? null,
    lastError: s?.lastError ?? null,
  };
}

function emitUpdate(id) {
  bus.emit('session', publicState(id));
}

/** Extrai um texto legivel de qualquer tipo de mensagem. */
function readMessage(m) {
  const c = m.message ?? {};
  if (c.conversation) return { type: 'text', body: c.conversation };
  if (c.extendedTextMessage?.text) return { type: 'text', body: c.extendedTextMessage.text };
  if (c.imageMessage) return { type: 'image', body: c.imageMessage.caption || '' };
  if (c.videoMessage) return { type: 'video', body: c.videoMessage.caption || '' };
  if (c.audioMessage) return { type: c.audioMessage.ptt ? 'audio' : 'file', body: '' };
  if (c.documentMessage) return { type: 'document', body: c.documentMessage.fileName || '' };
  if (c.stickerMessage) return { type: 'sticker', body: '' };
  if (c.locationMessage) return { type: 'location', body: '' };
  if (c.contactMessage) return { type: 'contact', body: c.contactMessage.displayName || '' };
  if (c.reactionMessage) return null; // reacoes nao viram linha na conversa
  if (c.protocolMessage) return null;
  return { type: 'other', body: '' };
}

function relevantJid(jid) {
  if (!jid) return false;
  if (isJidBroadcast?.(jid) || isJidStatusBroadcast?.(jid)) return false;
  if (isJidNewsletter?.(jid)) return false;
  return true;
}

export async function startSession(id) {
  const existing = live.get(id);
  if (existing && ['open', 'connecting', 'qr'].includes(existing.status)) return publicState(id);

  const dir = join(AUTH_DIR, id);
  mkdirSync(dir, { recursive: true });

  const state = live.get(id) ?? { retries: 0 };
  state.status = 'connecting';
  state.qr = null;
  state.lastError = null;
  live.set(id, state);
  emitUpdate(id);

  const { state: authState, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: authState.creds,
      keys: makeCacheableSignalKeyStore(authState.keys, logger),
    },
    // O painel nao precisa se marcar como online -- assim as notificacoes
    // continuam chegando no celular do atendente.
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    browser: ['MB Painel', 'Chrome', '121.0.0'],
  });

  state.sock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      state.status = 'qr';
      state.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      emitUpdate(id);
    }

    if (connection === 'open') {
      state.status = 'open';
      state.qr = null;
      state.pairingCode = null;
      state.retries = 0;
      state.me = {
        jid: jidNormalizedUser(sock.user?.id ?? ''),
        name: sock.user?.name ?? null,
        phone: (sock.user?.id ?? '').split(':')[0],
      };
      emitUpdate(id);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      state.sock = null;

      if (loggedOut) {
        state.status = 'logged_out';
        state.lastError = 'Sessao encerrada no celular. Leia o QR de novo.';
        rmSync(dir, { recursive: true, force: true });
        emitUpdate(id);
        return;
      }

      if (state.retries >= MAX_RETRIES) {
        state.status = 'error';
        state.lastError = `Falhou ${MAX_RETRIES}x seguidas (codigo ${code}). Reinicie manualmente.`;
        emitUpdate(id);
        return;
      }

      state.retries += 1;
      state.status = 'reconnecting';
      emitUpdate(id);
      const delay = Math.min(30000, 2000 * 2 ** (state.retries - 1));
      setTimeout(() => startSession(id).catch(() => {}), delay);
    }
  });

  // Nomes de contato/grupo, para a lista nao ficar so com numeros.
  const learnNames = (items) => {
    for (const it of items ?? []) {
      const jid = it.id ?? it.jid;
      const name = it.name ?? it.subject ?? it.notify ?? it.verifiedName;
      if (jid && name && relevantJid(jid)) store.renameChat(id, jid, name);
    }
  };
  sock.ev.on('contacts.upsert', learnNames);
  sock.ev.on('contacts.update', learnNames);
  sock.ev.on('chats.upsert', learnNames);
  sock.ev.on('messaging-history.set', ({ chats, contacts }) => {
    learnNames(chats);
    learnNames(contacts);
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;

    for (const m of messages) {
      const jid = m.key?.remoteJid;
      if (!relevantJid(jid)) continue;

      const parsed = readMessage(m);
      if (!parsed) continue;

      const message = {
        id: m.key.id,
        jid,
        fromMe: !!m.key.fromMe,
        author: m.key.participant ?? null,
        ts: Number(m.messageTimestamp ?? Math.floor(Date.now() / 1000)) * 1000,
        type: parsed.type,
        body: parsed.body,
      };

      const chat = store.saveMessage(id, { ...message, chatName: m.pushName ?? null });
      bus.emit('message', { session: id, chat, message });
    }
  });

  return publicState(id);
}

/** Codigo de 8 digitos para parear sem escanear QR. phone = 5511999998888 */
export async function requestPairingCode(id, phone) {
  const s = live.get(id);
  if (!s?.sock) throw new Error('Sessao nao esta conectando. Inicie antes.');
  if (s.sock.authState.creds.registered) throw new Error('Sessao ja registrada.');
  const code = await s.sock.requestPairingCode(String(phone).replace(/\D/g, ''));
  s.pairingCode = code;
  emitUpdate(id);
  return code;
}

export async function sendText(id, jid, text) {
  const s = live.get(id);
  if (s?.status !== 'open' || !s.sock) throw new Error('Sessao nao conectada.');
  return s.sock.sendMessage(jid, { text });
}

export async function markRead(id, jid) {
  store.markRead(id, jid);
}

export async function stopSession(id) {
  const s = live.get(id);
  if (s?.sock) {
    s.sock.ev.removeAllListeners();
    s.sock.end(undefined);
  }
  if (s) {
    s.sock = null;
    s.status = 'stopped';
  }
  emitUpdate(id);
}

/** Desconecta de verdade: derruba o dispositivo no celular e apaga tudo. */
export async function removeSession(id) {
  const s = live.get(id);
  try {
    await s?.sock?.logout();
  } catch {
    // a sessao ja podia estar fora do ar
  }
  await stopSession(id);
  live.delete(id);
  rmSync(join(AUTH_DIR, id), { recursive: true, force: true });
  store.forget(id);
  bus.emit('session', { id, status: 'removed' });
}

/** Sessoes conhecidas = as vivas + as que tem credencial no disco. */
export function listSessions() {
  const ids = new Set(live.keys());
  if (existsSync(AUTH_DIR)) {
    for (const d of readdirSync(AUTH_DIR, { withFileTypes: true })) {
      if (d.isDirectory()) ids.add(d.name);
    }
  }
  return [...ids].sort().map(publicState);
}

/** Religa no boot tudo que ja tinha credencial salva. */
export async function restoreAll() {
  if (!existsSync(AUTH_DIR)) return;
  for (const d of readdirSync(AUTH_DIR, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    if (!existsSync(join(AUTH_DIR, d.name, 'creds.json'))) continue;
    await startSession(d.name).catch((e) => logger.error({ e }, `falha ao religar ${d.name}`));
  }
}
