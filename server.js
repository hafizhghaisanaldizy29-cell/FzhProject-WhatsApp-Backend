import express from 'express';
import cors from 'cors';
import admin from 'firebase-admin';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 3000);

// FzhAI Worker memakai kontrak POST { messages: [{ role, content }] }
// dan mengembalikan { success: true, reply: string }.
const FZHAI_WORKER_URL = String(
  process.env.FZHAI_WORKER_URL ||
  'https://fzh-ai-api.hafizhghaisanaldizy29.workers.dev/'
).trim();
const FZHAI_TIMEOUT_MS = Math.max(5000, Math.min(60000, Number(process.env.FZHAI_TIMEOUT_MS || 30000))); 

const OWNER_EMAIL = String(
  process.env.OWNER_EMAIL || ''
).trim().toLowerCase();

const rawOrigins = [
  process.env.FRONTEND_ORIGINS,
  process.env.FRONTEND_ORIGIN
].filter(Boolean).join(',');

const FRONTEND_ORIGINS = rawOrigins
  .split(',')
  .map(x => x.trim().replace(/\/$/, ''))
  .filter(Boolean);

const SESSION_ROOT = path.resolve(
  process.env.SESSION_DIR ||
  process.env.AUTH_DIR ||
  path.join(__dirname, 'data', 'sessions')
);

const BOT_ROOT = path.resolve(
  process.env.BOT_ROOT ||
  path.join(__dirname, 'data', 'bot')
);

const BOT_SOURCE_ROOT = path.join(BOT_ROOT, 'current');
const BOT_META_FILE = path.join(BOT_ROOT, 'bot.json');
const BOT_TEMP_ROOT = path.join(BOT_ROOT, 'tmp');

const MAX_BOT_ZIP_BYTES =
  Number(process.env.MAX_BOT_ZIP_MB || 50) * 1024 * 1024;

// WhatsApp needs a short moment to finish opening its WebSocket
// before requestPairingCode() is called. Railway can override this.
const PAIRING_CODE_DELAY_MS = Math.max(3000, Math.min(10000,
  Number(process.env.PAIRING_CODE_DELAY_MS || 5000)
));

const SERVICE_ACCOUNT_JSON =
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
  process.env.FIREBASE_SERVICE_ACCOUNT ||
  '';

const app = express();

app.disable('x-powered-by');

app.use(express.json({ limit: '10kb' }));

/*
 * ZIP upload dikirim sebagai application/zip.
 * Tidak memakai multipart dependency tambahan.
 */
app.use(
  '/api/bot/upload',
  express.raw({
    type: [
      'application/zip',
      'application/x-zip-compressed',
      'application/octet-stream'
    ],
    limit: `${Number(process.env.MAX_BOT_ZIP_MB || 50)}mb`
  })
);

app.use(cors({
  origin(origin, cb) {
    if (
      !origin ||
      FRONTEND_ORIGINS.length === 0 ||
      FRONTEND_ORIGINS.includes(origin.replace(/\/$/, ''))
    ) {
      return cb(null, true);
    }

    return cb(
      new Error(`Origin tidak diizinkan: ${origin}`)
    );
  },

  methods: [
    'GET',
    'POST',
    'DELETE',
    'OPTIONS'
  ],

  allowedHeaders: [
    'Content-Type',
    'Authorization'
  ]
}));

if (!SERVICE_ACCOUNT_JSON) {
  console.error(
    'Atur FIREBASE_SERVICE_ACCOUNT_JSON atau FIREBASE_SERVICE_ACCOUNT pada Railway Variables.'
  );
  process.exit(1);
}

if (!OWNER_EMAIL) {
  console.error(
    'Atur OWNER_EMAIL pada Railway Variables.'
  );
  process.exit(1);
}

try {
  const serviceAccount =
    JSON.parse(SERVICE_ACCOUNT_JSON);

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
} catch (error) {
  console.error(
    'Service account Firebase tidak valid:',
    error.message
  );

  process.exit(1);
}

const logger = pino({
  level: process.env.LOG_LEVEL || 'info'
});

/*
|--------------------------------------------------------------------------
| RUNTIME
|--------------------------------------------------------------------------
|
| Tidak lagi:
|
| runtime.socket
|
| yang hanya bisa menampung satu user.
|
| Sekarang:
|
| sessions.get(firebaseUid)
|
| setiap user memiliki socket + auth state + reconnect sendiri.
|
*/

const sessions = new Map();

const botRuntime = {
  name: 'HFZZ AI',
  version: '3',
  enabled: false,
  installed: false,
  updatedAt: null,
  uploadedAt: null,
  sourceHash: null
};

/*
|--------------------------------------------------------------------------
| UTILITIES
|--------------------------------------------------------------------------
*/

function safeUid(uid) {
  return String(uid || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 128);
}

function sessionDirectory(uid) {
  return path.join(
    SESSION_ROOT,
    safeUid(uid)
  );
}

function sleep(ms) {
  return new Promise(resolve =>
    setTimeout(resolve, ms)
  );
}

function normalizePhone(value) {
  return String(value || '')
    .replace(/\D/g, '');
}

function isValidPhone(phone) {
  return /^\d{10,15}$/.test(phone);
}

function publicBotInfo() {
  return {
    ok: true,
    name: botRuntime.name,
    version: botRuntime.version,
    enabled: botRuntime.enabled,
    installed: botRuntime.installed,
    updatedAt: botRuntime.updatedAt,
    uploadedAt: botRuntime.uploadedAt
  };
}

function publicSession(session) {
  if (!session) {
    return {
      state: 'disconnected',
      pairingCode: null,
      phone: null,
      message: 'Belum ada sesi WhatsApp.'
    };
  }

  return {
    state: session.state,
    pairingCode: session.pairingCode,
    phone: session.phone,
    message: session.message,
    connectedAt: session.connectedAt,
    reconnectAttempts: session.reconnectAttempts
  };
}

/*
|--------------------------------------------------------------------------
| BOT METADATA
|--------------------------------------------------------------------------
*/

async function loadBotMetadata() {
  try {
    const raw = await fs.readFile(
      BOT_META_FILE,
      'utf8'
    );

    const parsed = JSON.parse(raw);

    if (typeof parsed.name === 'string') {
      botRuntime.name = parsed.name;
    }

    if (typeof parsed.version === 'string') {
      botRuntime.version = parsed.version;
    }

    if (typeof parsed.enabled === 'boolean') {
      botRuntime.enabled = parsed.enabled;
    }

    botRuntime.updatedAt =
      parsed.updatedAt || null;

    botRuntime.uploadedAt =
      parsed.uploadedAt || null;

    botRuntime.sourceHash =
      parsed.sourceHash || null;
  } catch {
    await saveBotMetadata();
  }

  // Mesin HFZZ AI sekarang tertanam langsung di server.js melalui
  // listener messages.upsert + integrasi FzhAI Worker; tidak membutuhkan
  // folder source ZIP terpisah agar status instalasi dianggap terpasang.
  botRuntime.installed = true;
}

async function saveBotMetadata() {
  await fs.mkdir(
    BOT_ROOT,
    { recursive: true }
  );

  await fs.writeFile(
    BOT_META_FILE,
    JSON.stringify(
      {
        name: botRuntime.name,
        version: botRuntime.version,
        enabled: botRuntime.enabled,
        installed: botRuntime.installed,
        updatedAt: botRuntime.updatedAt,
        uploadedAt: botRuntime.uploadedAt,
        sourceHash: botRuntime.sourceHash
      },
      null,
      2
    ),
    'utf8'
  );
}

/*
|--------------------------------------------------------------------------
| FIREBASE AUTH
|--------------------------------------------------------------------------
*/

async function authenticate(req) {
  const header =
    req.headers.authorization || '';

  if (!header.startsWith('Bearer ')) {
    throw new Error(
      'Token login website tidak ditemukan.'
    );
  }

  const token = header.slice(7).trim();

  if (!token) {
    throw new Error(
      'Token autentikasi kosong.'
    );
  }

  return admin.auth().verifyIdToken(token);
}

async function userAuth(req, res, next) {
  try {
    const decoded =
      await authenticate(req);

    req.user = decoded;

    return next();
  } catch {
    return res.status(401).json({
      error:
        'Sesi login tidak valid atau sudah kedaluwarsa. Login ulang.'
    });
  }
}

async function ownerOnly(req, res, next) {
  try {
    const decoded =
      await authenticate(req);

    const email =
      String(decoded.email || '')
        .trim()
        .toLowerCase();

    if (!email || email !== OWNER_EMAIL) {
      return res.status(403).json({
        error:
          'Akses hanya untuk akun owner.'
      });
    }

    req.user = decoded;
    req.owner = decoded;

    return next();
  } catch {
    return res.status(401).json({
      error:
        'Sesi login tidak valid atau sudah kedaluwarsa. Login ulang.'
    });
  }
}

/*
|--------------------------------------------------------------------------
| ZIP VALIDATION
|--------------------------------------------------------------------------
|
| Node.js built-in tidak mempunyai ZIP extractor.
| Karena itu server tidak mengeksekusi ZIP yang diterima.
|
| Upload disimpan sebagai source archive untuk tahap
| validation/extraction adapter berikutnya.
|
| Ini sengaja agar ZIP tidak menjadi arbitrary-code execution.
|
*/

function looksLikeZip(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    return false;
  }

  if (buffer.length < 4) {
    return false;
  }

  const a = buffer[0];
  const b = buffer[1];
  const c = buffer[2];
  const d = buffer[3];

  return (
    a === 0x50 &&
    b === 0x4b &&
    (
      c === 0x03 &&
      d === 0x04
    ||
      c === 0x05 &&
      d === 0x06
    ||
      c === 0x07 &&
      d === 0x08
    )
  );
}

function calculateHash(buffer) {
  return crypto
    .createHash('sha256')
    .update(buffer)
    .digest('hex');
}

/*
|--------------------------------------------------------------------------
| SESSION FACTORY
|--------------------------------------------------------------------------
*/

function createSession(uid) {
  const existing =
    sessions.get(uid);

  if (existing) {
    return existing;
  }

  const session = {
    uid,

    socket: null,

    authState: null,
    saveCreds: null,

    state: 'idle',

    phone: null,
    pairingCode: null,

    message:
      'Belum ada sesi WhatsApp.',

    pairingRequested: false,
    pairingRequestTimer: null,

    starting: false,

    reconnectAttempts: 0,

    reconnectTimer: null,

    generation: 0,

    manualDisconnect: false,

    connectedAt: null,

    lastSendAt: 0,

    // Riwayat percakapan AI dipisahkan per kontak WhatsApp.
    aiHistories: new Map(),
    aiBusy: new Set(),
    aiRecentMessageIds: new Set()
  };

  sessions.set(
    uid,
    session
  );

  return session;
}

function isCurrent(session, generation, socket) {
  return (
    !session.manualDisconnect &&
    session.generation === generation &&
    session.socket === socket
  );
}

/*
 * Avoid requesting the pairing code immediately when the socket first
 * reports `connecting`. At that point the WebSocket may not be ready yet,
 * which commonly causes Baileys to throw `Connection Closed` (428).
 * Wait for the connecting/QR event to settle, then request exactly once.
 */
function schedulePairingCodeRequest(
  session,
  socket,
  generation,
  phoneNumber,
  resetPendingTimer = false
) {
  if (session.pairingRequestTimer) {
    if (!resetPendingTimer) return;
    clearTimeout(session.pairingRequestTimer);
    session.pairingRequestTimer = null;
  }

  if (
    session.pairingRequested ||
    session.pairingCode ||
    socket.authState.creds.registered
  ) {
    return;
  }

  session.message =
    'Koneksi WhatsApp sedang disiapkan. Menunggu koneksi stabil…';

  session.pairingRequestTimer = setTimeout(async () => {
    session.pairingRequestTimer = null;

    if (
      !isCurrent(session, generation, socket) ||
      socket.authState.creds.registered ||
      session.state === 'disconnected'
    ) {
      return;
    }

    session.pairingRequested = true;

    try {
      const code = await socket.requestPairingCode(phoneNumber);

      if (!isCurrent(session, generation, socket)) {
        return;
      }

      session.pairingCode = String(code);
      session.state = 'pairing';
      session.message =
        'Kode pairing diterima. Masukkan kode pada menu Perangkat Tertaut WhatsApp.';

      logger.info(
        { uid: session.uid, phoneLast4: phoneNumber.slice(-4) },
        'WhatsApp pairing code generated'
      );
    } catch (error) {
      if (!isCurrent(session, generation, socket)) {
        return;
      }

      const statusCode =
        error?.output?.statusCode ??
        error?.statusCode ??
        'unknown';
      const detail =
        error?.message ||
        error?.output?.payload?.message ||
        'Kesalahan tidak diketahui';

      session.pairingRequested = false;
      session.message =
        `WhatsApp belum siap memberikan kode (status ${statusCode}). ${detail}`;

      logger.warn(
        { uid: session.uid, statusCode, detail },
        'WhatsApp pairing code request failed'
      );

      // Keep the socket lifecycle handler in control. If WhatsApp has
      // actually closed the connection, connection.update will reconnect it.
      if (/connection closed/i.test(detail) || statusCode === 428) {
        session.state = 'connecting';
        return;
      }

      session.state = 'disconnected';
    }
  }, PAIRING_CODE_DELAY_MS);
}

/*
|--------------------------------------------------------------------------
| RECONNECT
|--------------------------------------------------------------------------
*/

function scheduleReconnect(
  session,
  delayMs,
  reason
) {
  if (
    session.manualDisconnect ||
    session.reconnectTimer
  ) {
    return;
  }

  session.reconnectAttempts += 1;

  if (session.reconnectAttempts > 6) {
    session.state = 'disconnected';

    session.message =
      `WhatsApp belum berhasil tersambung setelah 6 percobaan. Penyebab terakhir: ${reason}.`;

    session.reconnectTimer = null;

    return;
  }

  const wait = Math.min(
    delayMs *
      (2 ** (
        session.reconnectAttempts - 1
      )),
    15000
  );

  session.state = 'connecting';

  session.message =
    `WhatsApp menyambungkan ulang sesi (${session.reconnectAttempts}/6)…`;

  session.reconnectTimer =
    setTimeout(async () => {
      session.reconnectTimer = null;

      if (
        session.manualDisconnect ||
        !session.authState ||
        !session.saveCreds
      ) {
        return;
      }

      try {
        await openSocket(
          session,
          session.phone,
          session.authState,
          session.saveCreds
        );
      } catch (error) {
        session.state =
          'disconnected';

        session.message =
          `Gagal reconnect: ${
            error?.message ||
            'kesalahan tidak diketahui'
          }`;
      }
    }, wait);
}

/*
|--------------------------------------------------------------------------
| FZHAI WHATSAPP AUTO-REPLY
|--------------------------------------------------------------------------
*/

function extractWhatsAppText(message) {
  const content = message?.message;
  if (!content) return '';

  const text =
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    '';

  return String(text).trim().slice(0, 4000);
}

async function handleIncomingWhatsAppMessage(session, socket, message) {
  if (!botRuntime.enabled || session.state !== 'connected' || session.socket !== socket) return;
  if (!message || message.key?.fromMe) return;

  const jid = String(message.key?.remoteJid || '');
  // Bot hanya membalas chat pribadi, bukan grup, status, broadcast, atau channel.
  if (!jid.endsWith('@s.whatsapp.net')) return;

  const text = extractWhatsAppText(message);
  if (!text) return;

  const messageId = String(message.key?.id || '');
  if (messageId && session.aiRecentMessageIds.has(messageId)) return;
  if (messageId) {
    session.aiRecentMessageIds.add(messageId);
    if (session.aiRecentMessageIds.size > 500) {
      session.aiRecentMessageIds = new Set(Array.from(session.aiRecentMessageIds).slice(-250));
    }
  }

  if (session.aiBusy.has(jid)) {
    logger.info({ uid: session.uid, jid }, 'Skip incoming message while AI is replying');
    return;
  }

  session.aiBusy.add(jid);
  try {
    const history = session.aiHistories.get(jid) || [];
    history.push({ role: 'user', content: text });

    const response = await fetch(FZHAI_WORKER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: history.slice(-20) }),
      signal: AbortSignal.timeout(FZHAI_TIMEOUT_MS)
    });

    let data;
    try { data = await response.json(); }
    catch { throw new Error(`FzhAI mengirim respons bukan JSON (HTTP ${response.status}).`); }

    if (!response.ok || data?.success !== true || typeof data?.reply !== 'string' || !data.reply.trim()) {
      throw new Error(data?.error || `FzhAI gagal memproses pesan (HTTP ${response.status}).`);
    }

    const reply = data.reply.trim().slice(0, 4000);
    // Simpan hanya pasangan pesan yang berhasil diproses.
    history.push({ role: 'assistant', content: reply });
    session.aiHistories.set(jid, history.slice(-20));

    // Cek ulang status sebelum mengirim, agar tombol nonaktif menghentikan balasan tertunda.
    if (botRuntime.enabled && session.state === 'connected' && session.socket === socket) {
      await socket.sendMessage(jid, { text: reply });
      logger.info({ uid: session.uid, jid }, 'HFZZ AI replied to incoming WhatsApp message');
    }
  } catch (error) {
    logger.error({ err: error, uid: session.uid, jid }, 'HFZZ AI auto-reply failed');
  } finally {
    session.aiBusy.delete(jid);
  }
}

/*
|--------------------------------------------------------------------------
| OPEN SOCKET
|--------------------------------------------------------------------------
*/

async function resolveWhatsAppWebVersion() {
  // Jangan memakai versi bawaan Baileys yang dapat tertinggal dari server WhatsApp.
  // HTTP 405 pada handshake saat ini cocok dengan penolakan client_revision lama.
  const response = await fetch('https://web.whatsapp.com/sw.js', {
    method: 'GET',
    headers: {
      'sec-fetch-site': 'none',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'accept': '*/*',
      'accept-language': 'en-US,en;q=0.9'
    },
    signal: AbortSignal.timeout(12000)
  });

  if (!response.ok) {
    throw new Error(`Gagal mengambil versi WhatsApp Web: HTTP ${response.status}`);
  }

  const body = await response.text();
  const match = body.match(/\\?"client_revision\\?":\s*(\d+)/);
  const revision = Number(match?.[1]);

  if (!Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error('client_revision tidak ditemukan pada web.whatsapp.com/sw.js');
  }

  return [2, 3000, revision];
}

async function openSocket(
  session,
  phoneNumber,
  authState,
  saveCreds
) {
  const generation =
    ++session.generation;

  if (session.pairingRequestTimer) {
    clearTimeout(session.pairingRequestTimer);
    session.pairingRequestTimer = null;
  }
  session.pairingRequested = false;

  session.authState =
    authState;

  session.saveCreds =
    saveCreds;

  session.phone =
    phoneNumber;

  session.state =
    'connecting';

  session.message =
    'Membuka koneksi WhatsApp…';

  /*
   * Sengaja menggunakan versi Baileys yang sudah
   * terpasang di Fzh Project.
   *
   * Tidak menggunakan fetchLatestWaWebVersion().
   */

  // Resolve revision langsung dari WhatsApp setiap kali socket baru dibuat.
  // Jangan fallback diam-diam ke versi internal Baileys karena versi itu
  // dapat ditolak WhatsApp dengan status 405.
  const waVersion = await resolveWhatsAppWebVersion();

  logger.info(
    { waVersion: waVersion.join('.') },
    'Using live WhatsApp Web version'
  );

  const socket =
    makeWASocket({
      version: waVersion,
      auth: authState,

      logger,

      markOnlineOnConnect: false,

      syncFullHistory: false
    });

  session.socket =
    socket;

  socket.ev.on(
    'creds.update',
    saveCreds
  );

  // Pesan masuk WhatsApp diproses hanya ketika owner mengaktifkan HFZZ AI.
  socket.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;

    for (const message of messages) {
      try {
        await handleIncomingWhatsAppMessage(session, socket, message);
      } catch (error) {
        logger.error({ err: error, uid: session.uid }, 'Incoming WhatsApp AI handler failed');
      }
    }
  });

  socket.ev.on(
    'connection.update',
    async ({
      connection,
      qr,
      lastDisconnect
    }) => {
      if (
        !isCurrent(
          session,
          generation,
          socket
        )
      ) {
        return;
      }

      /*
       * Pairing code: delay the request until the WebSocket is ready.
       */
      if (
        (connection === 'connecting' || qr) &&
        !socket.authState.creds.registered
      ) {
        // A QR event is the stronger readiness signal. When it arrives,
        // restart the delay so we do not request from an early connecting event.
        schedulePairingCodeRequest(
          session,
          socket,
          generation,
          phoneNumber,
          Boolean(qr)
        );
      }

      /*
       * Connected.
       */

      if (connection === 'open') {
        if (
          !isCurrent(
            session,
            generation,
            socket
          )
        ) {
          return;
        }

        session.state =
          'connected';

        session.connectedAt =
          new Date().toISOString();

        session.pairingCode =
          null;

        session.reconnectAttempts =
          0;

        session.pairingRequested =
          false;

        session.message =
          'WhatsApp berhasil terhubung.';

        /*
         * Shared bot activation hanya berlaku
         * apabila owner mengaktifkannya.
         */
        if (botRuntime.enabled) {
          session.message =
            'WhatsApp terhubung. FZH Bot aktif.';
        }

        logger.info(
          {
            uid: session.uid,
            phoneLast4:
              String(phoneNumber)
                .slice(-4)
          },
          'WhatsApp session connected'
        );

        return;
      }

      /*
       * Closed.
       */

      if (connection === 'close') {
        if (
          !isCurrent(
            session,
            generation,
            socket
          )
        ) {
          return;
        }

        const error =
          lastDisconnect?.error;

        if (session.pairingRequestTimer) {
          clearTimeout(session.pairingRequestTimer);
          session.pairingRequestTimer = null;
        }

        const statusCode =
          error?.output?.statusCode ??
          error?.statusCode ??
          'unknown';

        const detail =
          error?.message ||
          error?.output?.payload?.message ||
          'Tidak ada detail dari WhatsApp.';

        session.socket =
          null;

        session.pairingCode =
          null;

        session.pairingRequested =
          false;

        logger.warn(
          {
            uid: session.uid,
            statusCode,
            detail
          },
          'WhatsApp session closed'
        );

        if (
          statusCode ===
          DisconnectReason.loggedOut
        ) {
          session.state =
            'disconnected';

          session.message =
            'Sesi WhatsApp logout. Silakan pairing kembali.';

          session.phone =
            null;

          return;
        }

        if (
          statusCode ===
          DisconnectReason.restartRequired
        ) {
          session.state =
            'connecting';

          session.message =
            'WhatsApp sedang menyelesaikan koneksi…';

          scheduleReconnect(
            session,
            500,
            `restartRequired (${statusCode})`
          );

          return;
        }

        const permanent = [
          DisconnectReason.badSession,
          DisconnectReason.connectionReplaced,
          DisconnectReason.forbidden,
          DisconnectReason.multideviceMismatch
        ].includes(statusCode);

        if (statusCode === 405) {
          session.message =
            'WhatsApp menolak versi klien (405). Backend harus memakai versi WhatsApp Web terbaru; periksa Railway Logs untuk baris Using live WhatsApp Web version.';
        }

        if (
          !permanent &&
          session.reconnectAttempts < 6
        ) {
          scheduleReconnect(
            session,
            1000,
            `kode ${statusCode}: ${detail}`
          );
        } else {
          session.state =
            'disconnected';

          session.message =
            `Koneksi ditutup (kode ${statusCode}). ${detail}`;
        }
      }
    }
  );

  return socket;
}

/*
|--------------------------------------------------------------------------
| USER PAIRING
|--------------------------------------------------------------------------
*/

async function startPairing(
  uid,
  phoneNumber
) {
  const session =
    createSession(uid);

  if (session.starting) {
    throw new Error(
      'Permintaan koneksi sedang diproses. Tunggu sebentar.'
    );
  }

  if (
    session.socket &&
    [
      'connecting',
      'pairing',
      'connected'
    ].includes(session.state)
  ) {
    if (
      session.phone === phoneNumber
    ) {
      return publicSession(session);
    }

    throw new Error(
      'Sesi WhatsApp lain masih aktif pada akun ini. Putuskan sesi terlebih dahulu.'
    );
  }

  session.starting =
    true;

  session.manualDisconnect =
    false;

  session.state =
    'connecting';

  session.message =
    'Membuka koneksi ke WhatsApp…';

  session.pairingCode =
    null;

  if (session.pairingRequestTimer) {
    clearTimeout(session.pairingRequestTimer);
    session.pairingRequestTimer = null;
  }

  session.phone =
    phoneNumber;

  session.pairingRequested =
    false;

  session.reconnectAttempts =
    0;

  if (session.reconnectTimer) {
    clearTimeout(
      session.reconnectTimer
    );
  }

  session.reconnectTimer =
    null;

  try {
    const directory =
      sessionDirectory(uid);

    await fs.mkdir(
      directory,
      {
        recursive: true
      }
    );

    const {
      state,
      saveCreds
    } =
      await useMultiFileAuthState(
        directory
      );

    await openSocket(
      session,
      phoneNumber,
      state,
      saveCreds
    );

    return await new Promise(
      (resolve, reject) => {
        const startedAt =
          Date.now();

        const timer =
          setInterval(() => {
            if (
              session.pairingCode ||
              session.state ===
                'connected'
            ) {
              clearInterval(timer);

              resolve(
                publicSession(
                  session
                )
              );

              return;
            }

            if (
              session.state ===
              'disconnected'
            ) {
              clearInterval(timer);

              reject(
                new Error(
                  session.message
                )
              );

              return;
            }

            if (
              Date.now() -
                startedAt >
              45000
            ) {
              clearInterval(timer);

              const staleSocket = session.socket;
              if (session.pairingRequestTimer) {
                clearTimeout(session.pairingRequestTimer);
                session.pairingRequestTimer = null;
              }
              session.generation += 1;
              session.socket = null;
              session.pairingCode = null;
              session.pairingRequested = false;
              session.state = 'disconnected';
              session.message =
                'Waktu pairing habis. Silakan coba hubungkan kembali.';

              try {
                staleSocket?.end(
                  new Error('Pairing timeout')
                );
              } catch {}

              reject(
                new Error(
                  'WhatsApp belum memberikan kode pairing dalam 45 detik. Coba hubungkan kembali.'
                )
              );
            }
          }, 250);
        }
      );
  } catch (error) {
    session.socket =
      null;

    session.state =
      'disconnected';

    session.pairingCode =
      null;

    session.message =
      error?.message ||
      'Gagal memulai koneksi WhatsApp.';

    throw error;
  } finally {
    session.starting =
      false;
  }
}

/*
|--------------------------------------------------------------------------
| DISCONNECT USER
|--------------------------------------------------------------------------
*/

async function disconnectSession(
  uid,
  removeAuth = true
) {
  const session =
    sessions.get(uid);

  if (!session) {
    return {
      ok: true,
      message:
        'Tidak ada sesi aktif.'
    };
  }

  session.manualDisconnect =
    true;

  session.generation += 1;

  if (session.reconnectTimer) {
    clearTimeout(
      session.reconnectTimer
    );
  }

  session.reconnectTimer =
    null;

  if (session.pairingRequestTimer) {
    clearTimeout(session.pairingRequestTimer);
    session.pairingRequestTimer = null;
  }

  const socket =
    session.socket;

  session.socket =
    null;

  session.state =
    'disconnected';

  session.pairingCode =
    null;

  session.pairingRequested =
    false;

  session.authState =
    null;

  session.saveCreds =
    null;

  session.connectedAt =
    null;

  session.message =
    'Sesi WhatsApp diputus.';

  if (socket) {
    try {
      await socket.logout();
    } catch {
      try {
        socket.end(undefined);
      } catch {}
    }
  }

  if (removeAuth) {
    try {
      await fs.rm(
        sessionDirectory(uid),
        {
          recursive: true,
          force: true
        }
      );
    } catch {}
  }

  sessions.delete(uid);

  return {
    ok: true,
    message:
      'Sesi WhatsApp berhasil diputus.'
  };
}

/*
|--------------------------------------------------------------------------
| BOT INFO
|--------------------------------------------------------------------------
*/

app.get(
  '/',
  (_req, res) => {
    res.json({
      ok: true,
      service:
        'Fzh Project WhatsApp API',
      version:
        '2.0.0',
      bot:
        publicBotInfo()
    });
  }
);

app.get(
  '/health',
  (_req, res) => {
    res.json({
      ok: true,
      service:
        'Fzh Project WhatsApp API',
      version:
        '2.0.0',
      sessions:
        sessions.size,
      bot:
        publicBotInfo()
    });
  }
);

/*
|--------------------------------------------------------------------------
| USER BOT API
|--------------------------------------------------------------------------
*/

app.get(
  '/api/bot/info',
  userAuth,
  (_req, res) => {
    res.json(
      publicBotInfo()
    );
  }
);

app.get(
  '/api/bot/status',
  userAuth,
  (req, res) => {
    const session =
      sessions.get(
        req.user.uid
      );

    res.json({
      ok: true,
      bot:
        publicBotInfo(),
      session:
        publicSession(session)
    });
  }
);

app.get(
  '/api/bot/pair/status',
  userAuth,
  (req, res) => {
    const session =
      sessions.get(
        req.user.uid
      );

    res.json({
      ok: true,
      ...publicSession(session)
    });
  }
);

const pairHandler =
  async (req, res) => {
    const phoneNumber =
      normalizePhone(
        req.body?.phoneNumber ||
        req.body?.number
      );

    if (
      !isValidPhone(phoneNumber)
    ) {
      return res.status(400).json({
        error:
          'Nomor harus 10–15 digit dan menyertakan kode negara. Contoh Indonesia: 6281234567890.'
      });
    }

    try {
      const result =
        await startPairing(
          req.user.uid,
          phoneNumber
        );

      return res.json({
        ok: true,
        ...result
      });
    } catch (error) {
      return res.status(502).json({
        error:
          error?.message ||
          'Tidak dapat membuat pairing.'
      });
    }
  };

app.post(
  [
    '/api/bot/pair',
    '/api/bot/connect'
  ],
  userAuth,
  pairHandler
);

/*
|--------------------------------------------------------------------------
| OLD WHATSAPP PAIRING ENDPOINT
|--------------------------------------------------------------------------
|
| Tetap dipertahankan.
| Perbedaannya: sekarang mengikuti Firebase UID.
|
*/

app.get(
  '/api/whatsapp/status',
  userAuth,
  (req, res) => {
    const session =
      sessions.get(
        req.user.uid
      );

    res.json({
      ok: true,
      ...publicSession(session)
    });
  }
);

app.post(
  [
    '/api/whatsapp/connect',
    '/api/whatsapp/pair'
  ],
  userAuth,
  pairHandler
);

/*
|--------------------------------------------------------------------------
| SAFE MESSAGE TEST
|--------------------------------------------------------------------------
|
| Tidak menerima payload/kode.
| Hanya mengirim teks biasa.
|
*/

const SAFE_TEST_TYPES = {
  crashinvis:
    'CRASH INVIS',

  delaycrash:
    'DELAY CRASH',

  megaCrashFusion:
    'MEGA CRASH FUSION',

  FrezeNewCrash:
    'FREEZE NEW CRASH',

  forceClick:
    'FORCE CLICK',

  CAllUi:
    'CAllUi',

  CAllUinew:
    'CAllUinew',

  DELAY:
    'DELAY',

  DELAYCOROUSEL:
    'DELAYCOROUSEL',

  DELAYCRASHNEW:
    'DELAYCRASHNEW',

  DELAYDURATION:
    'DELAYDURATION',

  DOCUSQL:
    'DOCUSQL',

  FORCECLICK:
    'FORCECLICK',

  FORCEEXPIRE:
    'FORCEEXPIRE',

  FORCENEW:
    'FORCENEW',

  UiNEW:
    'UiNEW'
};

const sendTypeHandler =
  async (req, res) => {
    const targetNumber =
      normalizePhone(
        req.body?.targetNumber ||
        req.body?.target ||
        req.body?.number
      );

    const bugType =
      String(
        req.body?.bugType ||
        req.body?.type ||
        ''
      );

    const label =
      SAFE_TEST_TYPES[
        bugType
      ];

    if (
      !isValidPhone(
        targetNumber
      )
    ) {
      return res.status(400).json({
        error:
          'TARGET NUMBER harus 10–15 digit dan memakai kode negara.'
      });
    }

    if (!label) {
      return res.status(400).json({
        error:
          'BUG TYPE tidak dikenal.'
      });
    }

    const session =
      sessions.get(
        req.user.uid
      );

    if (
      !session ||
      session.state !==
        'connected' ||
      !session.socket
    ) {
      return res.status(409).json({
        error:
          'WhatsApp pengirim belum CONNECTED.'
      });
    }

    if (
      Date.now() -
        session.lastSendAt <
      8000
    ) {
      return res.status(429).json({
        error:
          'Tunggu 8 detik sebelum mengirim lagi.'
      });
    }

    try {
      session.lastSendAt =
        Date.now();

      const jid =
        `${targetNumber}@s.whatsapp.net`;

      const message =
        `Fzh Project · Uji tipe\n\n` +
        `Tipe yang dipilih: ${label}\n\n` +
        `Ini adalah notifikasi uji. ` +
        `Tidak ada kode atau payload yang dijalankan pada perangkat penerima.`;

      const result =
        await session.socket.sendMessage(
          jid,
          {
            text: message
          }
        );

      return res.json({
        ok: true,
        message:
          `Notifikasi WhatsApp untuk tipe ${label} berhasil dikirim.`,
        messageId:
          result?.key?.id ||
          null,
        target:
          targetNumber,
        bugType
      });
    } catch (error) {
      logger.error(
        {
          err: error,
          uid:
            req.user.uid
        },
        'WhatsApp test notification failed'
      );

      return res.status(502).json({
        error:
          'WhatsApp gagal mengirim notifikasi: ' +
          (
            error?.message ||
            'kesalahan tidak diketahui'
          )
      });
    }
  };

app.post(
  [
    '/api/whatsapp/send-type',
    '/api/whatsapp/send'
  ],
  userAuth,
  sendTypeHandler
);

/*
|--------------------------------------------------------------------------
| SEND NORMAL TEXT MESSAGE
|--------------------------------------------------------------------------
| Only sends plain text to one phone number. No files, media,
| automation payloads, or group messaging are accepted here.
*/
app.post(
  '/api/whatsapp/send-message',
  userAuth,
  async (req, res) => {
    const targetNumber = normalizePhone(
      req.body?.targetNumber || req.body?.number
    );
    const message = String(req.body?.message || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\u0000/g, '')
      .trim();

    if (!isValidPhone(targetNumber)) {
      return res.status(400).json({
        error: 'Nomor penerima harus 10–15 digit dan memakai kode negara.'
      });
    }

    if (!message || message.length > 1000) {
      return res.status(400).json({
        error: 'Pesan wajib diisi dan maksimal 1.000 karakter.'
      });
    }

    const session = sessions.get(req.user.uid);
    if (!session || session.state !== 'connected' || !session.socket) {
      return res.status(409).json({
        error: 'WhatsApp pengirim belum CONNECTED.'
      });
    }

    if (Date.now() - session.lastSendAt < 8000) {
      return res.status(429).json({
        error: 'Tunggu 8 detik sebelum mengirim pesan berikutnya.'
      });
    }

    try {
      session.lastSendAt = Date.now();
      const jid = `${targetNumber}@s.whatsapp.net`;
      const result = await session.socket.sendMessage(jid, { text: message });
      logger.info(
        { uid: req.user.uid, targetLast4: targetNumber.slice(-4), messageId: result?.key?.id || null },
        'WhatsApp text message sent'
      );
      return res.json({
        ok: true,
        message: 'Pesan WhatsApp berhasil dikirim.',
        target: targetNumber,
        messageId: result?.key?.id || null
      });
    } catch (error) {
      logger.error(
        { err: error, uid: req.user.uid, targetLast4: targetNumber.slice(-4) },
        'WhatsApp text message failed'
      );
      return res.status(502).json({
        error: 'WhatsApp gagal mengirim pesan: ' + (error?.message || 'kesalahan tidak diketahui')
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| USER DISCONNECT
|--------------------------------------------------------------------------
*/

app.post(
  '/api/bot/disconnect',
  userAuth,
  async (req, res) => {
    try {
      return res.json(
        await disconnectSession(
          req.user.uid,
          true
        )
      );
    } catch (error) {
      return res.status(500).json({
        error:
          error?.message ||
          'Gagal memutuskan sesi.'
      });
    }
  }
);

app.post(
  '/api/whatsapp/disconnect',
  userAuth,
  async (req, res) => {
    try {
      return res.json(
        await disconnectSession(
          req.user.uid,
          true
        )
      );
    } catch (error) {
      return res.status(500).json({
        error:
          error?.message ||
          'Gagal memutuskan sesi.'
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| OWNER: BOT STATUS
|--------------------------------------------------------------------------
*/

app.get(
  '/api/bot/owner/status',
  ownerOnly,
  (_req, res) => {
    res.json({
      ok: true,

      bot:
        publicBotInfo(),

      activeSessions:
        [...sessions.values()]
          .map(publicSession)
    });
  }
);

/*
|--------------------------------------------------------------------------
| OWNER: RENAME
|--------------------------------------------------------------------------
*/

app.post(
  '/api/bot/rename',
  ownerOnly,
  async (req, res) => {
    const name =
      String(
        req.body?.name || ''
      ).trim();

    if (
      !name ||
      name.length > 80
    ) {
      return res.status(400).json({
        error:
          'Nama bot harus 1–80 karakter.'
      });
    }

    botRuntime.name =
      name;

    botRuntime.updatedAt =
      new Date().toISOString();

    await saveBotMetadata();

    return res.json({
      ok: true,
      message:
        'Nama bot berhasil diperbarui.',
      bot:
        publicBotInfo()
    });
  }
);

/*
|--------------------------------------------------------------------------
| OWNER: ACTIVATE
|--------------------------------------------------------------------------
*/

app.post(
  '/api/bot/activate',
  ownerOnly,
  async (_req, res) => {
    botRuntime.enabled =
      true;

    botRuntime.updatedAt =
      new Date().toISOString();

    await saveBotMetadata();

    return res.json({
      ok: true,
      message:
        'Bot global berhasil diaktifkan.',
      bot:
        publicBotInfo()
    });
  }
);

/*
|--------------------------------------------------------------------------
| OWNER: DEACTIVATE
|--------------------------------------------------------------------------
*/

app.post(
  '/api/bot/deactivate',
  ownerOnly,
  async (_req, res) => {
    botRuntime.enabled =
      false;

    botRuntime.updatedAt =
      new Date().toISOString();

    await saveBotMetadata();

    return res.json({
      ok: true,
      message:
        'Bot global berhasil dinonaktifkan.',
      bot:
        publicBotInfo()
    });
  }
);

/*
|--------------------------------------------------------------------------
| OWNER: UPLOAD ZIP
|--------------------------------------------------------------------------
|
| Frontend mengirim file langsung sebagai:
|
| Content-Type: application/zip
|
| Body = binary ZIP.
|
| Upload belum dieksekusi sebagai JavaScript.
|
*/

app.post(
  '/api/bot/upload',
  ownerOnly,
  async (req, res) => {
    try {
      const buffer =
        req.body;

      if (
        !Buffer.isBuffer(buffer) ||
        buffer.length === 0
      ) {
        return res.status(400).json({
          error:
            'File ZIP tidak ditemukan.'
        });
      }

      if (
        buffer.length >
        MAX_BOT_ZIP_BYTES
      ) {
        return res.status(413).json({
          error:
            `Ukuran ZIP melebihi batas ${Math.floor(MAX_BOT_ZIP_BYTES / 1024 / 1024)} MB.`
        });
      }

      if (
        !looksLikeZip(buffer)
      ) {
        return res.status(400).json({
          error:
            'File bukan ZIP yang valid.'
        });
      }

      await fs.mkdir(
        BOT_ROOT,
        {
          recursive: true
        }
      );

      await fs.mkdir(
        BOT_TEMP_ROOT,
        {
          recursive: true
        }
      );

      const hash =
        calculateHash(buffer);

      const temporaryFile =
        path.join(
          BOT_TEMP_ROOT,
          `${hash}.zip`
        );

      await fs.writeFile(
        temporaryFile,
        buffer
      );

      /*
       * Jangan langsung menjalankan ZIP.
       *
       * Kita simpan archive terverifikasi
       * untuk tahap extraction/inspection.
       */

      botRuntime.sourceHash =
        hash;

      botRuntime.uploadedAt =
        new Date().toISOString();

      botRuntime.updatedAt =
        new Date().toISOString();

      await saveBotMetadata();

      return res.json({
        ok: true,

        message:
          'ZIP bot berhasil diterima dan disimpan sebagai archive. Source belum dieksekusi.',

        sha256:
          hash,

        size:
          buffer.length,

        bot:
          publicBotInfo()
      });
    } catch (error) {
      logger.error(
        {
          err: error
        },
        'Bot ZIP upload failed'
      );

      return res.status(500).json({
        error:
          error?.message ||
          'Upload ZIP gagal.'
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| OWNER: UPDATE
|--------------------------------------------------------------------------
*/

app.post(
  '/api/bot/update',
  ownerOnly,
  async (_req, res) => {
    if (!botRuntime.sourceHash) {
      return res.status(409).json({
        error:
          'Belum ada source bot yang diupload.'
      });
    }

    botRuntime.updatedAt =
      new Date().toISOString();

    await saveBotMetadata();

    return res.json({
      ok: true,
      message:
        'Metadata bot diperbarui. Source tetap belum dieksekusi sampai adapter bot tervalidasi.',
      bot:
        publicBotInfo()
    });
  }
);

/*
|--------------------------------------------------------------------------
| OWNER: DELETE BOT
|--------------------------------------------------------------------------
*/

app.delete(
  '/api/bot/delete',
  ownerOnly,
  async (_req, res) => {
    try {
      /*
       * Jangan menghapus session WhatsApp user.
       *
       * Yang dihapus hanya source/metadata bot.
       */

      await fs.rm(
        BOT_SOURCE_ROOT,
        {
          recursive: true,
          force: true
        }
      );

      await fs.rm(
        BOT_TEMP_ROOT,
        {
          recursive: true,
          force: true
        }
      );

      botRuntime.installed =
        false;

      botRuntime.enabled =
        false;

      botRuntime.sourceHash =
        null;

      botRuntime.uploadedAt =
        null;

      botRuntime.updatedAt =
        new Date().toISOString();

      await saveBotMetadata();

      return res.json({
        ok: true,
        message:
          'Bot global berhasil dihapus.',
        bot:
          publicBotInfo()
      });
    } catch (error) {
      return res.status(500).json({
        error:
          error?.message ||
          'Gagal menghapus bot.'
      });
    }
  }
);

/*
|--------------------------------------------------------------------------
| 404
|--------------------------------------------------------------------------
*/

app.use(
  (req, res) =>
    res.status(404).json({
      error:
        `Endpoint tidak ditemukan: ${req.method} ${req.path}.`
    })
);

/*
|--------------------------------------------------------------------------
| ERROR HANDLER
|--------------------------------------------------------------------------
*/

app.use(
  (
    error,
    _req,
    res,
    _next
  ) => {
    logger.error(
      {
        err: error
      },
      'HTTP request failed'
    );

    return res.status(403).json({
      error:
        error?.message ||
        'Permintaan ditolak.'
    });
  }
);

/*
|--------------------------------------------------------------------------
| STARTUP
|--------------------------------------------------------------------------
*/

await fs.mkdir(
  SESSION_ROOT,
  {
    recursive: true
  }
);

await fs.mkdir(
  BOT_ROOT,
  {
    recursive: true
  }
);

await loadBotMetadata();

app.listen(
  PORT,
  '0.0.0.0',
  () => {
    console.log(
      `Fzh Project WhatsApp API v2.0.0 listening on ${PORT}`
    );

    console.log(
      `Session root: ${SESSION_ROOT}`
    );

    console.log(
      `Bot root: ${BOT_ROOT}`
    );

    console.log(
      `Bot: ${botRuntime.name} v${botRuntime.version}`
    );
  }
);
