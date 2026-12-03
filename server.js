import express from 'express';
import cors from 'cors';
import admin from 'firebase-admin';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion
} from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
const rawOrigins = [process.env.FRONTEND_ORIGINS, process.env.FRONTEND_ORIGIN].filter(Boolean).join(',');
const FRONTEND_ORIGINS = rawOrigins.split(',').map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
const SESSION_DIR = path.resolve(
  process.env.SESSION_DIR || process.env.AUTH_DIR || path.join(__dirname, 'data', 'auth')
);
const SERVICE_ACCOUNT_JSON =
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT || '';
const APP_VERSION = '1.4.1';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(cors({
  origin(origin, cb) {
    if (!origin || FRONTEND_ORIGINS.length === 0 || FRONTEND_ORIGINS.includes(origin.replace(/\/$/, ''))) {
      return cb(null, true);
    }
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

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const runtime = {
  socket: null,
  state: 'idle',
  pairingCode: null,
  phone: null,
  message: 'Belum ada sesi WhatsApp.',
  pairingRequested: false,
  starting: false,
  authState: null,
  saveCreds: null,
  generation: 0,
  reconnectAttempts: 0,
  reconnectTimer: null,
  manualDisconnect: false,
  sessionResetPromise: null,
  waWebVersion: null,
  lastSendAt: 0
};

async function ownerOnly(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Token login website tidak ditemukan.' });
    }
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
  return {
    ok: true,
    state: runtime.state,
    pairingCode: runtime.pairingCode,
    message: runtime.message,
    waWebVersion: runtime.waWebVersion,
    connected: runtime.state === 'connected' && !!runtime.socket
  };
}

function isCurrent(generation, sock) {
  return !runtime.manualDisconnect &&
    runtime.generation === generation &&
    runtime.socket === sock;
}

function phoneFromCreds(creds) {
  const raw = String(creds?.me?.id || '');
  const number = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
  return /^\d{10,15}$/.test(number) ? number : '';
}

async function clearStaleAuthState(reason) {
  if (runtime.sessionResetPromise) return runtime.sessionResetPromise;

  const task = (async () => {
    runtime.pairingCode = null;
    runtime.pairingRequested = false;
    runtime.authState = null;
    runtime.saveCreds = null;
    runtime.phone = null;
    runtime.state = 'disconnected';
    runtime.message = `${reason} Sedang membersihkan kredensial lama agar CONNECT dapat membuat pairing baru…`;

    try {
      await fs.rm(SESSION_DIR, { recursive: true, force: true });
      await fs.mkdir(SESSION_DIR, { recursive: true });
      runtime.message = `${reason} Kredensial lama sudah dibersihkan. Tekan CONNECT untuk menautkan ulang.`;
      logger.info({ sessionDir: SESSION_DIR }, 'Stale WhatsApp auth state cleared');
    } catch (error) {
      runtime.message = `Sesi logout, tetapi pembersihan kredensial gagal: ${error.message}. Periksa volume dan izin folder Railway.`;
      logger.error({ err: error }, 'Failed to clear stale WhatsApp auth state');
      throw error;
    }
  })();

  runtime.sessionResetPromise = task;
  try {
    await task;
  } finally {
    if (runtime.sessionResetPromise === task) runtime.sessionResetPromise = null;
  }
}

function scheduleReconnect(generation, delayMs, reason) {
  if (runtime.manualDisconnect || generation !== runtime.generation || runtime.reconnectTimer) return;

  runtime.reconnectAttempts += 1;
  if (runtime.reconnectAttempts > 6) {
    runtime.state = 'disconnected';
    runtime.message = `WhatsApp belum berhasil tersambung setelah 6 percobaan. Penyebab terakhir: ${reason}. Tekan CONNECT untuk mencoba lagi.`;
    runtime.reconnectTimer = null;
    logger.error({ reason }, 'WhatsApp reconnect limit reached');
    return;
  }

  runtime.state = 'connecting';
  runtime.message = `WhatsApp menyambungkan ulang sesi (${runtime.reconnectAttempts}/6)…`;
  const wait = Math.min(delayMs * (2 ** (runtime.reconnectAttempts - 1)), 15000);
  logger.warn({ reason, attempt: runtime.reconnectAttempts, wait }, 'Scheduling WhatsApp reconnect');

  runtime.reconnectTimer = setTimeout(async () => {
    runtime.reconnectTimer = null;
    if (runtime.manualDisconnect || generation !== runtime.generation || !runtime.authState || !runtime.saveCreds) return;

    try {
      await openSocket(runtime.phone, runtime.authState, runtime.saveCreds);
    } catch (error) {
      logger.error({ err: error }, 'WhatsApp reconnect socket initialization failed');
      if (!runtime.manualDisconnect && runtime.state === 'connecting' && !runtime.socket) {
        runtime.state = 'disconnected';
        runtime.message = `Gagal membuka ulang koneksi WhatsApp: ${error?.message || 'kesalahan tidak diketahui'}. Tekan CONNECT untuk mencoba lagi.`;
      }
    }
  }, wait);
}

async function resolveCurrentWhatsAppWebVersion() {
  const result = await fetchLatestWaWebVersion({
    timeout: 10000,
    maxRedirects: 5,
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/javascript, application/javascript, */*;q=0.1',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Dest': 'serviceworker',
      'Sec-Fetch-Mode': 'same-origin',
      'Sec-Fetch-Site': 'same-origin'
    }
  });

  if (!result?.isLatest || !Array.isArray(result.version) || result.version.length !== 3) {
    const detail = result?.error?.message || result?.error?.toString?.() || 'client_revision tidak ditemukan';
    throw new Error(`Backend gagal membaca versi WhatsApp Web terbaru: ${detail}. Coba lagi setelah beberapa saat.`);
  }

  runtime.waWebVersion = result.version.join('.');
  logger.info({ waWebVersion: runtime.waWebVersion }, 'Resolved live WhatsApp Web version');
  return result.version;
}

async function openSocket(phoneNumber, authState, saveCreds) {
  const generation = ++runtime.generation;
  runtime.authState = authState;
  runtime.saveCreds = saveCreds;
  runtime.phone = phoneNumber || phoneFromCreds(authState?.creds) || null;
  runtime.pairingCode = null;
  runtime.pairingRequested = false;
  runtime.state = 'connecting';
  runtime.message = 'Memeriksa versi WhatsApp Web terbaru…';

  let sock;
  try {
    const waVersion = await resolveCurrentWhatsAppWebVersion();
    if (runtime.generation !== generation || runtime.manualDisconnect) return null;

    runtime.message = `Membuka koneksi WhatsApp Web versi ${runtime.waWebVersion}…`;
    sock = makeWASocket({
      version: waVersion,
      auth: authState,
      logger,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    if (runtime.generation !== generation || runtime.manualDisconnect) {
      try { sock.end(undefined); } catch {}
      return null;
    }

    runtime.socket = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
      if (runtime.generation !== generation || runtime.manualDisconnect) return;

      if (qr && !sock.authState.creds.registered && !runtime.pairingRequested) {
        runtime.pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(phoneNumber);
          if (!isCurrent(generation, sock)) return;
          runtime.pairingCode = String(code);
          runtime.state = 'pairing';
          runtime.message = 'Kode pairing diterima dari WhatsApp. Masukkan pada menu Perangkat Tertaut → Tautkan dengan nomor telepon.';
          logger.info({ phoneLast4: String(phoneNumber || '').slice(-4) }, 'WhatsApp pairing code generated');
        } catch (error) {
          if (!isCurrent(generation, sock)) return;
          runtime.state = 'disconnected';
          runtime.message = `WhatsApp gagal membuat kode pairing: ${error?.message || 'kesalahan tidak diketahui'}`;
          runtime.pairingCode = null;
          runtime.socket = null;
          try { sock.end(error); } catch {}
          logger.error({ err: error }, 'WhatsApp pairing code generation failed');
        }
      }

      if (connection === 'open') {
        if (!isCurrent(generation, sock)) return;
        runtime.state = 'connected';
        runtime.pairingCode = null;
        runtime.reconnectAttempts = 0;
        runtime.pairingRequested = false;
        runtime.phone = runtime.phone || phoneFromCreds(sock.authState?.creds);
        runtime.message = 'WhatsApp berhasil terhubung.';
        logger.info({ phoneLast4: String(runtime.phone || '').slice(-4) }, 'WhatsApp connection opened');
        return;
      }

      if (connection === 'close') {
        if (!isCurrent(generation, sock)) return;

        const error = lastDisconnect?.error;
        const statusCode = Number(error?.output?.statusCode ?? error?.statusCode ?? 0);
        const detail = error?.message || error?.output?.payload?.message || 'Tidak ada detail dari WhatsApp.';

        runtime.socket = null;
        runtime.pairingCode = null;
        runtime.pairingRequested = false;
        logger.warn({ statusCode: statusCode || 'unknown', detail }, 'WhatsApp connection closed');

        if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.badSession) {
          const reason = statusCode === DisconnectReason.loggedOut
            ? 'Sesi WhatsApp telah logout dari perangkat tertaut.'
            : 'Kredensial sesi WhatsApp tidak valid (bad session).';
          runtime.state = 'disconnected';
          runtime.message = `${reason} Kredensial lama akan dibersihkan. Tekan CONNECT untuk pairing ulang.`;
          runtime.phone = null;
          runtime.authState = null;
          runtime.saveCreds = null;
          void clearStaleAuthState(reason).catch(() => {});
          return;
        }

        if (statusCode === DisconnectReason.restartRequired) {
          runtime.state = 'connecting';
          runtime.message = 'Perangkat berhasil ditautkan. WhatsApp sedang menyelesaikan koneksi…';
          scheduleReconnect(generation, 500, `restartRequired (${statusCode})`);
          return;
        }

        const permanent = [
          DisconnectReason.connectionReplaced,
          DisconnectReason.forbidden,
          DisconnectReason.multideviceMismatch
        ].includes(statusCode);

        if (!permanent && runtime.reconnectAttempts < 6) {
          scheduleReconnect(generation, 1000, `kode ${statusCode || 'unknown'}: ${detail}`);
        } else {
          runtime.state = 'disconnected';
          runtime.message = statusCode === 405
            ? `WhatsApp menolak handshake koneksi (405). Versi Web backend: ${runtime.waWebVersion || 'tidak terdeteksi'}. Detail: ${detail}`
            : `Koneksi WhatsApp ditutup oleh server (kode ${statusCode || 'unknown'}). ${detail}`;
        }
      }
    });

    return sock;
  } catch (error) {
    if (runtime.generation === generation && !runtime.manualDisconnect) {
      runtime.socket = null;
      runtime.state = 'disconnected';
      runtime.pairingCode = null;
      runtime.message = `Gagal membuka koneksi WhatsApp: ${error?.message || 'kesalahan tidak diketahui'}`;
    }
    throw error;
  }
}

async function waitForPairingOrConnection(timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (runtime.pairingCode || runtime.state === 'connected') {
        clearInterval(timer);
        resolve(publicStatus());
        return;
      }

      if (runtime.state === 'disconnected') {
        clearInterval(timer);
        reject(new Error(runtime.message));
        return;
      }

      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        const staleSocket = runtime.socket;
        runtime.generation += 1;
        runtime.socket = null;
        runtime.state = 'disconnected';
        runtime.pairingCode = null;
        runtime.pairingRequested = false;
        runtime.message = 'WhatsApp tidak menyelesaikan pairing/koneksi dalam 60 detik. Periksa jaringan dan Railway Logs, lalu tekan CONNECT lagi.';
        if (staleSocket) {
          try { staleSocket.end(new Error('Initial connection timeout')); } catch {}
        }
        reject(new Error(runtime.message));
      }
    }, 250);
  });
}

async function startPairing(phoneNumber) {
  if (runtime.starting) throw new Error('Permintaan koneksi sedang diproses. Tunggu sampai status diperbarui.');
  if (runtime.sessionResetPromise) await runtime.sessionResetPromise;

  if (runtime.socket && ['connecting', 'pairing', 'connected'].includes(runtime.state)) {
    const activePhone = runtime.phone || phoneFromCreds(runtime.authState?.creds);
    if (!activePhone || activePhone === phoneNumber) return publicStatus();
    throw new Error('Sesi WhatsApp lain masih aktif. Tekan DISCONNECT terlebih dahulu sebelum mengganti nomor.');
  }

  runtime.starting = true;
  runtime.manualDisconnect = false;
  runtime.state = 'connecting';
  runtime.message = 'Membuka koneksi ke WhatsApp…';
  runtime.pairingCode = null;
  runtime.phone = phoneNumber;
  runtime.pairingRequested = false;
  runtime.reconnectAttempts = 0;
  if (runtime.reconnectTimer) clearTimeout(runtime.reconnectTimer);
  runtime.reconnectTimer = null;

  try {
    await fs.mkdir(SESSION_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

    const storedPhone = phoneFromCreds(state?.creds);
    if (state?.creds?.registered && storedPhone && storedPhone !== phoneNumber) {
      throw new Error(`Sesi tersimpan milik nomor yang berakhiran ${storedPhone.slice(-4)}, bukan nomor yang dimasukkan. Tekan DISCONNECT untuk menghapus sesi lama lalu CONNECT ulang.`);
    }

    await openSocket(phoneNumber, state, saveCreds);
    return await waitForPairingOrConnection();
  } catch (error) {
    if (!runtime.socket && runtime.state !== 'connected') {
      runtime.state = 'disconnected';
      runtime.pairingCode = null;
      runtime.message = error?.message || 'Gagal memulai koneksi WhatsApp.';
    }
    throw error;
  } finally {
    runtime.starting = false;
  }
}

async function restoreSavedSession() {
  if (runtime.starting) return;
  runtime.starting = true;
  try {
    await fs.mkdir(SESSION_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    if (!state?.creds?.registered) {
      runtime.state = 'idle';
      runtime.message = 'Belum ada sesi WhatsApp tersimpan. Masukkan nomor lalu tekan CONNECT.';
      return;
    }

    const savedPhone = phoneFromCreds(state.creds);
    runtime.manualDisconnect = false;
    runtime.reconnectAttempts = 0;
    runtime.state = 'connecting';
    runtime.message = 'Memulihkan sesi WhatsApp yang tersimpan…';
    logger.info({ phoneLast4: savedPhone.slice(-4) }, 'Restoring persisted WhatsApp session');
    await openSocket(savedPhone || null, state, saveCreds);
  } catch (error) {
    runtime.state = 'disconnected';
    runtime.message = `Sesi tersimpan gagal dipulihkan: ${error?.message || 'kesalahan tidak diketahui'}. Tekan CONNECT untuk mencoba lagi.`;
    logger.error({ err: error }, 'WhatsApp session restore failed');
  } finally {
    runtime.starting = false;
  }
}

app.get('/', (_req, res) => res.json({
  ok: true,
  service: 'Fzh Project WhatsApp API',
  version: APP_VERSION,
  waWebVersion: runtime.waWebVersion,
  state: runtime.state
}));
app.get('/health', (_req, res) => res.json({
  ok: true,
  service: 'Fzh Project WhatsApp API',
  version: APP_VERSION,
  waWebVersion: runtime.waWebVersion,
  state: runtime.state
}));
app.get('/api/whatsapp/status', ownerOnly, (_req, res) => res.json(publicStatus()));

const pairHandler = async (req, res) => {
  const phoneNumber = String(req.body?.phoneNumber || req.body?.number || '').replace(/\D/g, '');
  if (!/^\d{10,15}$/.test(phoneNumber)) {
    return res.status(400).json({
      error: 'Nomor harus 10–15 digit dan menyertakan kode negara. Contoh Indonesia: 6281234567890.'
    });
  }

  try {
    return res.json(await startPairing(phoneNumber));
  } catch (error) {
    return res.status(502).json({ error: error.message || 'Tidak dapat membuat pairing.' });
  }
};
app.post(['/api/whatsapp/connect', '/api/whatsapp/pair'], ownerOnly, pairHandler);

// SEND NOW: pengiriman pesan biasa yang aman.
// Field `payload` tetap diterima agar kontrak API lama tidak rusak, tetapi
// tidak dieksekusi sebagai perintah/kode. Jika ada payload, nilainya hanya
// dijadikan isi pesan teks biasa.
const sendTypeHandler = async (req, res) => {
  const targetNumber = String(req.body?.targetNumber || req.body?.target || req.body?.number || '').replace(/\D/g, '');
  const rawMessage = req.body?.message;
  const rawPayload = req.body?.payload;

  let message = '';
  if (rawMessage !== undefined && rawMessage !== null) {
    message = typeof rawMessage === 'string'
      ? rawMessage.trim()
      : JSON.stringify(rawMessage);
  } else if (rawPayload !== undefined && rawPayload !== null) {
    message = typeof rawPayload === 'string'
      ? rawPayload.trim()
      : JSON.stringify(rawPayload);
  }

  if (!/^\d{10,15}$/.test(targetNumber)) {
    return res.status(400).json({ error: 'TARGET NUMBER harus 10–15 digit dan memakai kode negara.' });
  }
  if (!message) {
    return res.status(400).json({ error: 'Message atau payload wajib diisi.' });
  }
  if (message.length > 1000) {
    return res.status(400).json({ error: 'Pesan maksimal 1000 karakter.' });
  }
  if (runtime.state !== 'connected' || !runtime.socket) {
    return res.status(409).json({ error: 'WhatsApp pengirim belum CONNECTED. Selesaikan pairing terlebih dahulu.' });
  }
  if (Date.now() - runtime.lastSendAt < 8000) {
    return res.status(429).json({ error: 'Tunggu 8 detik sebelum mengirim lagi.' });
  }

  try {
    const jid = `${targetNumber}@s.whatsapp.net`;
    const result = await runtime.socket.sendMessage(jid, { text: message });
    runtime.lastSendAt = Date.now();
    logger.info({
      targetLast4: targetNumber.slice(-4),
      messageId: result?.key?.id || null,
      sourceField: rawMessage !== undefined ? 'message' : rawPayload !== undefined ? 'payload' : 'default'
    }, 'Owner sent ordinary WhatsApp text');

    return res.json({
      ok: true,
      message: 'Pesan WhatsApp berhasil dikirim.',
      messageId: result?.key?.id || null,
      target: targetNumber,
      sourceField: rawMessage !== undefined ? 'message' : rawPayload !== undefined ? 'payload' : 'default'
    });
  } catch (error) {
    logger.error({ err: error }, 'WhatsApp text send failed');
    return res.status(502).json({ error: 'WhatsApp gagal mengirim pesan: ' + (error?.message || 'kesalahan tidak diketahui') });
  }
};
app.post(['/api/whatsapp/send-type', '/api/whatsapp/send'], ownerOnly, sendTypeHandler);

app.post('/api/whatsapp/disconnect', ownerOnly, async (_req, res) => {
  runtime.manualDisconnect = true;
  runtime.generation += 1;
  if (runtime.reconnectTimer) clearTimeout(runtime.reconnectTimer);
  runtime.reconnectTimer = null;

  const socket = runtime.socket;
  runtime.socket = null;
  runtime.state = 'disconnected';
  runtime.pairingCode = null;
  runtime.phone = null;
  runtime.pairingRequested = false;
  runtime.authState = null;
  runtime.saveCreds = null;
  runtime.message = 'Memutuskan sesi WhatsApp…';

  if (socket) {
    try {
      await socket.logout();
    } catch {
      try { socket.end(undefined); } catch {}
    }
  }

  try {
    await fs.rm(SESSION_DIR, { recursive: true, force: true });
    await fs.mkdir(SESSION_DIR, { recursive: true });
    runtime.message = 'Sesi WhatsApp diputus dan kredensial lama dihapus. Tekan CONNECT untuk pairing baru.';
    return res.json(publicStatus());
  } catch (error) {
    runtime.message = `Gagal menghapus sesi autentikasi: ${error.message}`;
    return res.status(500).json({ error: runtime.message });
  }
});

app.use((req, res) => res.status(404).json({
  error: `Endpoint tidak ditemukan: ${req.method} ${req.path}. Pastikan server.js terbaru sudah di-deploy di Railway.`
}));
app.use((error, _req, res, _next) => {
  logger.error({ err: error }, 'HTTP request failed');
  return res.status(403).json({ error: error.message || 'Permintaan ditolak.' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Fzh Project WhatsApp API v${APP_VERSION} listening on ${PORT}; session directory: ${SESSION_DIR}`);
});
void server;

void restoreSavedSession();
