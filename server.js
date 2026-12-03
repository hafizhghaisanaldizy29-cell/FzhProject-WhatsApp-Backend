import express from 'express';
import cors from 'cors';
import admin from 'firebase-admin';
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
const rawOrigins = [process.env.FRONTEND_ORIGINS, process.env.FRONTEND_ORIGIN]
  .filter(Boolean).join(',');
const FRONTEND_ORIGINS = rawOrigins.split(',').map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
const SESSION_DIR = path.resolve(
  process.env.SESSION_DIR || process.env.AUTH_DIR || path.join(__dirname, 'data', 'auth')
);
const SERVICE_ACCOUNT_JSON = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT || '';
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(cors({
  origin(origin, cb) {
    if (!origin || FRONTEND_ORIGINS.length === 0 || FRONTEND_ORIGINS.includes(origin.replace(/\/$/, ''))) return cb(null, true);
    return cb(new Error(`Origin tidak diizinkan: ${origin}`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

if (!SERVICE_ACCOUNT_JSON) {
  console.error('Atur FIREBASE_SERVICE_ACCOUNT_JSON atau FIREBASE_SERVICE_ACCOUNT pada Railway Variables.');
  process.exit(1);
}
if (!OWNER_EMAIL) {
  console.error('Atur OWNER_EMAIL pada Railway Variables.');
  process.exit(1);
}
try {
  const serviceAccount = JSON.parse(SERVICE_ACCOUNT_JSON);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
} catch (error) {
  console.error('Service account Firebase tidak valid:', error.message);
  process.exit(1);
}

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });
const runtime = {
  socket: null, state: 'idle', pairingCode: null, phone: null,
  message: 'Belum ada sesi WhatsApp.', pairingRequested: false,
  starting: false, lastSendAt: 0
};

async function ownerOnly(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return res.status(401).json({ error: 'Token login website tidak ditemukan.' });
    const decoded = await admin.auth().verifyIdToken(header.slice(7));
    if (String(decoded.email || '').toLowerCase() !== OWNER_EMAIL) {
      return res.status(403).json({ error: 'Akses hanya untuk akun owner.' });
    }
    req.owner = decoded;
    return next();
  } catch {
    return res.status(401).json({ error: 'Sesi login tidak valid atau sudah kedaluwarsa. Login ulang.' });
  }
}

function publicStatus() {
  return { ok: true, state: runtime.state, pairingCode: runtime.pairingCode, message: runtime.message };
}

async function startPairing(phoneNumber) {
  if (runtime.starting) throw new Error('Permintaan koneksi sedang diproses. Tunggu sebentar.');
  if (runtime.socket && ['connecting', 'pairing', 'connected'].includes(runtime.state)) {
    if (runtime.phone === phoneNumber) return publicStatus();
    throw new Error('Sesi WhatsApp lain masih aktif. Putuskan sesi terlebih dahulu.');
  }
  runtime.starting = true;
  runtime.state = 'connecting';
  runtime.message = 'Membuka koneksi aman ke WhatsApp…';
  runtime.pairingCode = null;
  runtime.phone = phoneNumber;
  runtime.pairingRequested = false;
  try {
    await fs.mkdir(SESSION_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    const sock = makeWASocket({
      auth: state, logger, printQRInTerminal: false,
      markOnlineOnConnect: false, syncFullHistory: false
    });
    runtime.socket = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
      if (qr && !sock.authState.creds.registered && !runtime.pairingRequested) {
        runtime.pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(phoneNumber);
          runtime.pairingCode = String(code);
          runtime.state = 'pairing';
          runtime.message = 'Kode pairing diterima dari WhatsApp. Masukkan pada menu Perangkat Tertaut.';
        } catch (error) {
          runtime.state = 'disconnected';
          runtime.message = 'WhatsApp gagal membuat kode pairing: ' + (error?.message || 'kesalahan tidak diketahui');
          runtime.pairingCode = null;
          runtime.socket = null;
          logger.error({ err: error }, 'pairing code failed');
        }
      }
      if (connection === 'open') {
        runtime.state = 'connected';
        runtime.pairingCode = null;
        runtime.message = 'WhatsApp berhasil terhubung.';
      }
      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        runtime.state = 'disconnected';
        runtime.pairingCode = null;
        runtime.message = statusCode === DisconnectReason.loggedOut
          ? 'Sesi WhatsApp telah keluar. Hubungkan ulang untuk membuat sesi baru.'
          : 'Koneksi WhatsApp terputus. Periksa jaringan/backend lalu coba lagi.';
        runtime.socket = null;
        runtime.pairingRequested = false;
      }
    });
    return await new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (runtime.pairingCode || runtime.state === 'connected') {
          clearInterval(timer); resolve(publicStatus());
        } else if (runtime.state === 'disconnected') {
          clearInterval(timer); reject(new Error(runtime.message));
        } else if (Date.now() - startedAt > 30000) {
          clearInterval(timer); reject(new Error('WhatsApp belum memberikan kode dalam 30 detik. Periksa koneksi dan coba lagi.'));
        }
      }, 250);
    });
  } finally {
    runtime.starting = false;
  }
}

app.get('/', (_req, res) => res.json({ ok: true, service: 'Fzh Project WhatsApp API', version: '1.1.0' }));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'Fzh Project WhatsApp API', version: '1.1.0' }));

// Both legacy and current frontend route names are supported.
app.get('/api/whatsapp/status', ownerOnly, (_req, res) => res.json(publicStatus()));

const pairHandler = async (req, res) => {
  const phoneNumber = String(req.body?.phoneNumber || req.body?.number || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phoneNumber)) {
    return res.status(400).json({ error: 'Nomor harus 10–15 digit dan menyertakan kode negara. Contoh Indonesia: 6281234567890.' });
  }
  try { return res.json(await startPairing(phoneNumber)); }
  catch (error) { return res.status(502).json({ error: error.message || 'Tidak dapat membuat pairing.' }); }
};
app.post(['/api/whatsapp/connect', '/api/whatsapp/pair'], ownerOnly, pairHandler);

const SAFE_TEST_TYPES = {
  crashinvis: 'CRASH INVIS', delaycrash: 'DELAY CRASH', megaCrashFusion: 'MEGA CRASH FUSION',
  FrezeNewCrash: 'FREEZE NEW CRASH', forceClick: 'FORCE CLICK', CAllUi: 'CAllUi',
  CAllUinew: 'CAllUinew', DELAY: 'DELAY', DELAYCOROUSEL: 'DELAYCOROUSEL',
  DELAYCRASHNEW: 'DELAYCRASHNEW', DELAYDURATION: 'DELAYDURATION', DOCUSQL: 'DOCUSQL',
  FORCECLICK: 'FORCECLICK', FORCEEXPIRE: 'FORCEEXPIRE', FORCENEW: 'FORCENEW', UiNEW: 'UiNEW'
};

// Sends only a normal, non-executable test notification; no crash/freeze payloads are sent.
const sendTypeHandler = async (req, res) => {
  const targetNumber = String(req.body?.targetNumber || req.body?.target || req.body?.number || '').replace(/\D/g, '');
  const bugType = String(req.body?.bugType || req.body?.type || '');
  const label = SAFE_TEST_TYPES[bugType];
  if (!/^\d{10,15}$/.test(targetNumber)) return res.status(400).json({ error: 'TARGET NUMBER harus 10–15 digit dan memakai kode negara.' });
  if (!label) return res.status(400).json({ error: 'BUG TYPE tidak dikenal. Pilih salah satu tipe yang tersedia.' });
  if (runtime.state !== 'connected' || !runtime.socket) return res.status(409).json({ error: 'WhatsApp pengirim belum CONNECTED. Selesaikan pairing terlebih dahulu.' });
  if (Date.now() - runtime.lastSendAt < 8000) return res.status(429).json({ error: 'Tunggu 8 detik sebelum mengirim lagi.' });
  try {
    runtime.lastSendAt = Date.now();
    const jid = `${targetNumber}@s.whatsapp.net`;
    const message = `Fzh Project · Uji tipe\n\nTipe yang dipilih: ${label}\n\nIni adalah notifikasi uji. Tidak ada kode atau payload yang dijalankan pada perangkat penerima.`;
    const result = await runtime.socket.sendMessage(jid, { text: message });
    return res.json({ ok: true, message: `Notifikasi WhatsApp untuk tipe ${label} berhasil dikirim.`, messageId: result?.key?.id || null, target: targetNumber, bugType });
  } catch (error) {
    return res.status(502).json({ error: 'WhatsApp gagal mengirim notifikasi: ' + (error?.message || 'kesalahan tidak diketahui') });
  }
};
app.post(['/api/whatsapp/send-type', '/api/whatsapp/send'], ownerOnly, sendTypeHandler);

app.post('/api/whatsapp/disconnect', ownerOnly, async (_req, res) => {
  try {
    const socket = runtime.socket;
    runtime.socket = null;
    runtime.state = 'disconnected';
    runtime.pairingCode = null;
    runtime.phone = null;
    runtime.pairingRequested = false;
    runtime.message = 'Permintaan pemutusan sesi diproses.';
    if (socket) {
      try { await socket.logout(); } catch { try { socket.end(undefined); } catch {} }
    }
    await fs.rm(SESSION_DIR, { recursive: true, force: true });
    runtime.message = 'Sesi WhatsApp berhasil diputus dan data autentikasi pada backend dihapus.';
    return res.json(publicStatus());
  } catch (error) {
    runtime.message = 'Gagal memutus sesi: ' + error.message;
    return res.status(500).json({ error: runtime.message });
  }
});

app.use((req, res) => res.status(404).json({ error: `Endpoint tidak ditemukan: ${req.method} ${req.path}. Pastikan server.js terbaru sudah di-deploy di Railway.` }));
app.use((error, _req, res, _next) => res.status(403).json({ error: error.message || 'Permintaan ditolak.' }));
app.listen(PORT, '0.0.0.0', () => console.log(`Fzh Project WhatsApp API listening on ${PORT}; session directory: ${SESSION_DIR}`));
