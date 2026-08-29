import 'dotenv/config';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { Server as SocketServer } from 'socket.io';
import { store } from './store.js';
import {
  bus,
  startSession,
  stopSession,
  removeSession,
  listSessions,
  restoreAll,
  requestPairingCode,
  sendText,
  markRead,
} from './sessions.js';

const PORT = Number(process.env.PORT || 3333);
const TOKEN = process.env.PANEL_TOKEN;

if (!TOKEN) {
  console.error('Defina PANEL_TOKEN no .env antes de subir o painel.');
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());

// Autenticacao minima: um token unico no header. Suficiente para uso interno
// atras de HTTPS; se o painel for para varios atendentes, troque por usuarios.
app.use('/api', (req, res, next) => {
  if (req.get('x-panel-token') !== TOKEN) return res.status(401).json({ error: 'token invalido' });
  next();
});

const wrap = (fn) => (req, res) => {
  Promise.resolve(fn(req, res)).catch((e) => res.status(400).json({ error: e.message }));
};

app.get('/api/sessions', (req, res) => res.json(listSessions()));

app.post('/api/sessions', wrap(async (req, res) => {
  const id = String(req.body?.id || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-');
  if (!id) throw new Error('informe um id (ex: comercial, suporte, financeiro)');
  res.json(await startSession(id));
}));

app.post('/api/sessions/:id/start', wrap(async (req, res) => {
  res.json(await startSession(req.params.id));
}));

app.post('/api/sessions/:id/stop', wrap(async (req, res) => {
  await stopSession(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/sessions/:id/pair', wrap(async (req, res) => {
  const code = await requestPairingCode(req.params.id, req.body?.phone);
  res.json({ code });
}));

app.delete('/api/sessions/:id', wrap(async (req, res) => {
  await removeSession(req.params.id);
  res.json({ ok: true });
}));

app.get('/api/sessions/:id/chats', (req, res) => {
  res.json(store.chats(req.params.id));
});

app.get('/api/sessions/:id/chats/:jid/messages', (req, res) => {
  res.json(store.messages(req.params.id, req.params.jid));
});

app.post('/api/sessions/:id/chats/:jid/read', wrap(async (req, res) => {
  await markRead(req.params.id, req.params.jid);
  res.json({ ok: true });
}));

app.post('/api/sessions/:id/send', wrap(async (req, res) => {
  const { jid, text } = req.body ?? {};
  if (!jid || !text) throw new Error('jid e text sao obrigatorios');
  await sendText(req.params.id, jid, text);
  res.json({ ok: true });
}));

app.use(express.static(join(here, '..', 'public')));

const server = http.createServer(app);
const io = new SocketServer(server, { cors: { origin: false } });

io.use((socket, next) => {
  if (socket.handshake.auth?.token !== TOKEN) return next(new Error('token invalido'));
  next();
});

// Tudo que o gerenciador emite vira evento no painel, em tempo real.
bus.on('session', (s) => io.emit('session', s));
bus.on('message', (m) => io.emit('message', m));

server.listen(PORT, async () => {
  console.log(`Painel em http://localhost:${PORT}`);
  await restoreAll();
});
