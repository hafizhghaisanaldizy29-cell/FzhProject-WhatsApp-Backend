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

const OWNER_EMAIL = String(
  process.env.OWNER_EMAIL || ''
).trim().toLowerCase();

const rawOrigins = [
  process.env.FRONTEND_ORIGINS,
  process.env.FRONTEND_ORIGIN,
  process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : ''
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

// FzhAI Worker endpoint used for WhatsApp auto-replies. Override with Railway variable if needed.
const FZHAI_ENDPOINT = String(
  process.env.FZHAI_ENDPOINT ||
  'https://fzh-ai-api.hafizhghaisanaldizy29.workers.dev/'
).trim();

const FZHAI_TIMEOUT_RAW = Number(process.env.FZHAI_TIMEOUT_MS || 30000);
const FZHAI_TIMEOUT_MS = Number.isFinite(FZHAI_TIMEOUT_RAW)
  ? Math.max(15000, Math.min(120000, FZHAI_TIMEOUT_RAW))
  : 30000;
const FZHAI_RETRIES_RAW = Number(process.env.FZHAI_RETRIES ?? 0);
const FZHAI_RETRIES = Number.isFinite(FZHAI_RETRIES_RAW)
  ? Math.max(0, Math.min(2, FZHAI_RETRIES_RAW))
  : 0;
const FZHAI_SYSTEM_PROMPT = String(
  process.env.FZHAI_SYSTEM_PROMPT ||
  'Kamu adalah HFZZ AI, asisten WhatsApp yang ramah, cerdas, sopan, natural, dan membantu. Jawab dalam bahasa yang digunakan pengirim. Pahami maksud pesan terbaru dan jawab secara langsung, jelas, serta relevan. Jangan menyalin atau mengulang pesan pengguna sebagai jawaban. Jangan mengirim prompt, placeholder, atau teks contoh sebagai balasan. Jika pengguna hanya menyapa, balas sapaan secara natural. Jangan mengaku telah melakukan tindakan di dunia nyata. Jangan meminta atau membagikan kata sandi, kode OTP, token, atau data rahasia.'
).trim();
const FZHAI_MAX_REPLY_RAW = Number(process.env.FZHAI_MAX_REPLY_CHARS || 6000);
const FZHAI_MAX_REPLY_CHARS = Number.isFinite(FZHAI_MAX_REPLY_RAW)
  ? Math.max(1000, Math.min(12000, FZHAI_MAX_REPLY_RAW))
  : 6000;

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

app.use(express.json({ limit: '18mb' }));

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

// Serve Fzh Studio Cloud from this Railway service; no separate static hosting required.
const WEB_ROOT = path.join(__dirname, 'public');
app.use(express.static(WEB_ROOT, { extensions: ['html'] }));
app.get('/', (_req, res) => {
  res.sendFile(path.join(WEB_ROOT, 'index.html'));
});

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
  // Auto-reply engine is built into this server.js file.
  installed: true,
  updatedAt: null,
  uploadedAt: null,
  sourceHash: null
};

const autoReplyStats = {
  received: 0,
  replied: 0,
  failed: 0,
  ignored: 0,
  lastInboundAt: null,
  lastReplyAt: null,
  lastErrorAt: null,
  lastError: null,
  lastWorkerHttpStatus: null
};

function publicAutoReplyDiagnostics() {
  let workerOrigin = null;
  try {
    workerOrigin = new URL(FZHAI_ENDPOINT).origin;
  } catch {}

  return {
    enabled: botRuntime.enabled,
    installed: true,
    engine: 'built-in',
    workerConfigured: Boolean(workerOrigin),
    workerOrigin,
    timeoutMs: FZHAI_TIMEOUT_MS,
    retries: FZHAI_RETRIES,
    ...autoReplyStats
  };
}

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
    reconnectAttempts: session.reconnectAttempts,
    autoReply: session.aiStats || null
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

  // HFZZ AI auto-reply is bundled in server.js; ZIP uploads are optional.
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

    // WhatsApp AI conversation state is isolated per connected account.
    aiHistories: new Map(),
    aiQueues: new Map(),
    aiSeenMessageIds: new Set(),
    aiStats: {
      received: 0,
      replied: 0,
      failed: 0,
      ignored: 0,
      lastInboundAt: null,
      lastReplyAt: null,
      lastError: null
    }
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

function extractIncomingText(message) {
  let content = message?.message;

  // Unwrap common WhatsApp message wrappers.
  for (let i = 0; i < 8 && content; i += 1) {
    const next =
      content.ephemeralMessage?.message ||
      content.audioStickerMessage?.message ||
      content.soundStickerMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message ||
      content.viewOnceMessageV2Extension?.message ||
      content.documentWithCaptionMessage?.message ||
      content.editedMessage?.message;

    if (!next) break;
    content = next;
  }

  const interactiveText =
    content?.interactiveResponseMessage?.body?.text ||
    content?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
    content?.buttonsResponseMessage?.selectedDisplayText ||
    content?.templateButtonReplyMessage?.selectedDisplayText ||
    content?.listResponseMessage?.title ||
    '';

  const text =
    content?.conversation ||
    content?.extendedTextMessage?.text ||
    content?.imageMessage?.caption ||
    content?.videoMessage?.caption ||
    content?.documentMessage?.caption ||
    content?.audioMessage?.caption ||
    interactiveText ||
    '';

  return String(text).trim().slice(0, 6000);
}

function isDirectWhatsAppChat(remoteJid) {
  const jid = String(remoteJid || '');
  if (!jid || jid === 'status@broadcast') return false;
  if (jid.endsWith('@g.us')) return false;
  if (jid.endsWith('@broadcast')) return false;
  if (jid.endsWith('@newsletter')) return false;
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}

function contentToText(value, depth = 0) {
  if (depth > 5 || value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value.map(item => contentToText(item, depth + 1))
      .filter(Boolean).join('\n').trim();
  }
  if (typeof value === 'object') {
    const direct = [value.text, value.content, value.output_text];
    for (const candidate of direct) {
      const found = contentToText(candidate, depth + 1);
      if (found) return found;
    }
  }
  return '';
}

function extractFzhAiReply(data) {
  if (typeof data === 'string') return data.trim();
  if (!data || typeof data !== 'object') return '';

  const candidates = [
    data.reply,
    data.response,
    data.answer,
    data.output_text,
    data.text,
    data.content,
    data.output,
    data.message,
    data.data?.reply,
    data.data?.response,
    data.data?.answer,
    data.data?.output_text,
    data.data?.text,
    data.data?.content,
    data.data?.output,
    data.data?.result?.reply,
    data.data?.result?.response,
    data.data?.result?.text,
    data.data?.result?.content,
    data.result?.data?.reply,
    data.result?.data?.text,
    data.result?.reply,
    data.result?.response,
    data.result?.answer,
    data.result?.text,
    data.result?.content,
    data.choices?.[0]?.message?.content,
    data.choices?.[0]?.text,
    data.output?.[0]?.content,
    data.response?.output_text
  ];

  for (const candidate of candidates) {
    const text = contentToText(candidate);
    if (text) return text;
  }

  return '';
}

function recordAutoReplyError(error, status = null) {
  autoReplyStats.failed += 1;
  autoReplyStats.lastErrorAt = new Date().toISOString();
  autoReplyStats.lastError = String(error?.message || error || 'Unknown error').slice(0, 500);
  autoReplyStats.lastWorkerHttpStatus = status;
}

async function requestFzhAiReply(messages, metadata = {}) {
  const recentMessages = messages.slice(-20);
  const lastUserMessage = [...recentMessages].reverse()
    .find(item => item?.role === 'user')?.content || '';

  // Several aliases are sent together to support common Worker request contracts.
  // A Worker that only reads `messages` can ignore the other fields safely.
  const payload = {
    messages: recentMessages,
    history: recentMessages,
    message: lastUserMessage,
    prompt: lastUserMessage,
    text: lastUserMessage,
    input: lastUserMessage,
    conversationId: metadata.conversationId || 'whatsapp',
    conversation_id: metadata.conversationId || 'whatsapp',
    source: 'whatsapp',
    channel: 'whatsapp',
    sender: metadata.sender || null
  };

  let lastError = null;

  for (let attempt = 0; attempt <= FZHAI_RETRIES; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FZHAI_TIMEOUT_MS);

    try {
      const response = await fetch(FZHAI_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain;q=0.9, */*;q=0.8'
        },
        body: JSON.stringify(payload),
        cache: 'no-store',
        signal: controller.signal
      });

      autoReplyStats.lastWorkerHttpStatus = response.status;
      const rawBody = await response.text();
      let data;

      try {
        data = JSON.parse(rawBody);
      } catch {
        data = rawBody ? { reply: rawBody } : {};
      }

      const reply = extractFzhAiReply(data);
      const normalizedReply = String(reply || '')
        .normalize('NFKC')
        .toLocaleLowerCase('id-ID')
        .replace(/\s+/g, ' ')
        .replace(/[.!?。！？，,;:]+$/g, '')
        .trim();
      const echoedInput = recentMessages
        .filter(item => item?.role === 'user')
        .map(item => String(item?.content || '')
          .normalize('NFKC')
          .toLocaleLowerCase('id-ID')
          .replace(/\s+/g, ' ')
          .replace(/[.!?。！？，,;:]+$/g, '')
          .trim())
        .find(input => input.length >= 18 && input === normalizedReply);

      if (reply && echoedInput) {
        throw Object.assign(
          new Error('FzhAI Worker mengembalikan ulang pesan pengguna, bukan jawaban AI. Periksa kode Worker dan pastikan balasan diambil dari hasil OpenRouter, bukan dari input message/prompt.'),
          { status: 422 }
        );
      }

      const workerError =
        data?.error?.message ||
        data?.error ||
        data?.message && !reply ? data.message : null;

      if (!response.ok) {
        throw Object.assign(
          new Error(String(workerError || `FzhAI Worker HTTP ${response.status}: ${rawBody.slice(0, 300)}`)),
          { status: response.status }
        );
      }

      if (data?.success === false && !reply) {
        throw Object.assign(
          new Error(String(workerError || 'FzhAI Worker mengembalikan success=false tanpa balasan.')),
          { status: response.status }
        );
      }

      if (!reply) {
        throw Object.assign(
          new Error('Respons Worker diterima, tetapi teks balasan tidak ditemukan. Pastikan Worker mengembalikan reply/response/text atau OpenAI choices[0].message.content.'),
          { status: response.status }
        );
      }

      return reply;
    } catch (error) {
      lastError = error;
      const status = error?.status || null;
      const nonRetryable = [400, 401, 403, 404, 405, 413, 422].includes(status);
      if (attempt >= FZHAI_RETRIES || nonRetryable) break;
      await sleep(700 * (attempt + 1));
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError || new Error('FzhAI tidak mengembalikan balasan.');
}

function splitWhatsAppReply(text, maxLength = 3500) {
  const source = String(text || '').trim();
  if (!source) return [];
  const chunks = [];
  let remaining = source;

  while (remaining.length > maxLength) {
    let cut = remaining.lastIndexOf('\n', maxLength);
    if (cut < maxLength * 0.55) cut = remaining.lastIndexOf(' ', maxLength);
    if (cut < maxLength * 0.55) cut = maxLength;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

async function processIncomingWhatsAppMessage(
  session,
  socket,
  generation,
  message
) {
  if (!isCurrent(session, generation, socket)) return;

  const key = message?.key || {};
  const remoteJid = String(key.remoteJid || '');

  // Ignore the bot's own messages and non-private chats to prevent loops/spam.
  if (key.fromMe || !isDirectWhatsAppChat(remoteJid)) {
    autoReplyStats.ignored += 1;
    if (session.aiStats) session.aiStats.ignored += 1;
    return;
  }

  if (!botRuntime.enabled) {
    autoReplyStats.ignored += 1;
    if (session.aiStats) session.aiStats.ignored += 1;
    logger.warn({ uid: session.uid }, 'Incoming WhatsApp message skipped: HFZZ AI is disabled');
    return;
  }

  const messageId = String(key.id || '');
  if (!messageId) return;

  const dedupeKey = `${remoteJid}:${messageId}`;
  if (!(session.aiSeenMessageIds instanceof Set)) session.aiSeenMessageIds = new Set();
  if (session.aiSeenMessageIds.has(dedupeKey)) return;
  session.aiSeenMessageIds.add(dedupeKey);

  if (session.aiSeenMessageIds.size > 3000) {
    const oldest = session.aiSeenMessageIds.values().next().value;
    session.aiSeenMessageIds.delete(oldest);
  }

  const incomingText = extractIncomingText(message);
  if (!incomingText) {
    autoReplyStats.ignored += 1;
    if (session.aiStats) session.aiStats.ignored += 1;
    logger.info({ uid: session.uid, messageId }, 'Incoming WhatsApp message ignored: no supported text/caption');
    return;
  }

  autoReplyStats.received += 1;
  autoReplyStats.lastInboundAt = new Date().toISOString();
  if (session.aiStats) {
    session.aiStats.received += 1;
    session.aiStats.lastInboundAt = autoReplyStats.lastInboundAt;
  }

  logger.info({
    uid: session.uid,
    chatSuffix: remoteJid.slice(-12),
    messageId,
    messageLength: incomingText.length,
    botEnabled: botRuntime.enabled
  }, 'HFZZ AI received incoming WhatsApp message');

  if (!(session.aiHistories instanceof Map)) session.aiHistories = new Map();
  if (!(session.aiQueues instanceof Map)) session.aiQueues = new Map();

  // Process each contact sequentially so conversation history stays ordered.
  const previous = session.aiQueues.get(remoteJid) || Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    if (!botRuntime.enabled || !isCurrent(session, generation, socket)) return;

    const history = session.aiHistories.get(remoteJid) || [];
    const conversation = [
      ...history.slice(-18),
      { role: 'user', content: incomingText }
    ];
    const requestMessages = [
      { role: 'system', content: FZHAI_SYSTEM_PROMPT },
      ...conversation
    ];

    try {
      // Fast local replies: common commands and greetings do not wait for the AI Worker.
      const command = incomingText.trim().toLocaleLowerCase('id-ID').replace(/[.!?]+$/g, '');
      const menuCommands = ['.menu', 'menu', '/menu', '!menu', '.help', 'help', 'bantuan', '.bantuan'];
      const greetingCommands = ['halo', 'hai', 'hi', 'hello', 'helo', 'p', 'assalamualaikum', 'assalamu alaikum'];
      let instantReply = null;

      if (menuCommands.includes(command)) {
        instantReply = [
          '*HFZZ AI — MENU BANTUAN*',
          '',
          '• Kirim *halo* untuk menyapa HFZZ AI.',
          '• Kirim pertanyaan untuk mendapat jawaban AI.',
          '• Kirim *.menu* untuk menampilkan menu ini.',
          '',
          'Contoh: Apa itu JavaScript?'
        ].join('\n');
      } else if (greetingCommands.includes(command)) {
        instantReply = 'Halo! 👋 Saya HFZZ AI. Ada yang bisa saya bantu? Kirim pertanyaanmu, ya.';
      }

      if (instantReply) {
        try { await socket.readMessages([key]); } catch {}
        await socket.sendMessage(remoteJid, { text: instantReply }, { quoted: message });
        const updatedHistory = [
          ...history,
          { role: 'user', content: incomingText },
          { role: 'assistant', content: instantReply }
        ].slice(-20);
        session.aiHistories.set(remoteJid, updatedHistory);

        autoReplyStats.replied += 1;
        autoReplyStats.lastReplyAt = new Date().toISOString();
        autoReplyStats.lastError = null;
        if (session.aiStats) {
          session.aiStats.replied += 1;
          session.aiStats.lastReplyAt = autoReplyStats.lastReplyAt;
          session.aiStats.lastError = null;
        }
        logger.info({ uid: session.uid, chatSuffix: remoteJid.slice(-12), messageId }, 'HFZZ AI instant reply sent successfully');
        return;
      }

      // Mark as read and show typing while the AI is preparing its answer.
      try { await socket.readMessages([key]); } catch {}
      try { await socket.sendPresenceUpdate('composing', remoteJid); } catch {}

      const reply = (await requestFzhAiReply(requestMessages, {
        conversationId: remoteJid,
        sender: remoteJid
      })).slice(0, FZHAI_MAX_REPLY_CHARS);

      if (!botRuntime.enabled || !isCurrent(session, generation, socket)) return;

      const chunks = splitWhatsAppReply(reply);
      if (!chunks.length) throw new Error('HFZZ AI menghasilkan balasan kosong.');

      for (let index = 0; index < chunks.length; index += 1) {
        if (!botRuntime.enabled || !isCurrent(session, generation, socket)) return;
        await socket.sendMessage(
          remoteJid,
          { text: chunks[index] },
          index === 0 ? { quoted: message } : undefined
        );
      }

      session.aiHistories.set(remoteJid, [
        ...conversation,
        { role: 'assistant', content: reply }
      ].slice(-20));

      autoReplyStats.replied += 1;
      autoReplyStats.lastReplyAt = new Date().toISOString();
      autoReplyStats.lastError = null;
      if (session.aiStats) {
        session.aiStats.replied += 1;
        session.aiStats.lastReplyAt = autoReplyStats.lastReplyAt;
        session.aiStats.lastError = null;
      }

      logger.info({
        uid: session.uid,
        chatSuffix: remoteJid.slice(-12),
        messageId,
        replyLength: reply.length,
        chunks: chunks.length
      }, 'HFZZ AI auto-reply sent successfully');
    } catch (error) {
      recordAutoReplyError(error, error?.status || autoReplyStats.lastWorkerHttpStatus);
      if (session.aiStats) {
        session.aiStats.failed += 1;
        session.aiStats.lastError = autoReplyStats.lastError;
      }
      logger.error({
        uid: session.uid,
        chatSuffix: remoteJid.slice(-12),
        messageId,
        err: error
      }, 'HFZZ AI auto-reply failed');
    } finally {
      try { await socket.sendPresenceUpdate('paused', remoteJid); } catch {}
    }
  });

  session.aiQueues.set(remoteJid, task);
  try {
    await task;
  } finally {
    if (session.aiQueues.get(remoteJid) === task) {
      session.aiQueues.delete(remoteJid);
    }
  }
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

  // Log each real-time message event so missed auto-replies can be diagnosed.
  socket.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    const incoming = messages || [];
    logger.info({
      uid: session.uid,
      type,
      count: incoming.length,
      botEnabled: botRuntime.enabled,
      connectionState: session.state
    }, 'WhatsApp messages.upsert event received');

    for (const message of incoming) {
      void processIncomingWhatsAppMessage(
        session,
        socket,
        generation,
        message
      );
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
        '2.1.0',
      bot:
        publicBotInfo(),
      autoReply:
        publicAutoReplyDiagnostics()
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
        '2.1.0',
      sessions:
        sessions.size,
      bot:
        publicBotInfo(),
      autoReply:
        publicAutoReplyDiagnostics()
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
  '/api/bot/auto-reply/status',
  userAuth,
  (req, res) => {
    const session = sessions.get(req.user.uid);
    return res.json({
      ok: true,
      bot: publicBotInfo(),
      autoReply: publicAutoReplyDiagnostics(),
      session: publicSession(session)
    });
  }
);

app.post(
  '/api/bot/ai/test',
  ownerOnly,
  async (req, res) => {
    const message = String(req.body?.message || 'Balas singkat: HFZZ AI Worker berhasil diuji.').trim();
    if (!message || message.length > 2000) {
      return res.status(400).json({ error: 'Pesan uji harus 1–2000 karakter.' });
    }

    try {
      const reply = await requestFzhAiReply([
        { role: 'system', content: FZHAI_SYSTEM_PROMPT },
        { role: 'user', content: message }
      ], { conversationId: 'owner-worker-test', sender: 'owner-test' });

      return res.json({
        ok: true,
        workerHttpStatus: autoReplyStats.lastWorkerHttpStatus,
        reply,
        autoReply: publicAutoReplyDiagnostics()
      });
    } catch (error) {
      recordAutoReplyError(error, error?.status || autoReplyStats.lastWorkerHttpStatus);
      logger.error({ err: error }, 'FzhAI Worker test failed');
      return res.status(502).json({
        ok: false,
        error: error?.message || 'FzhAI Worker test gagal.',
        autoReply: publicAutoReplyDiagnostics()
      });
    }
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
| SAFE WHATSAPP MESSAGE API
|--------------------------------------------------------------------------
|
| Mendukung pesan teks dan media umum melalui Firebase-authenticated API.
| Tidak menerima URL eksternal, command, atau payload yang dieksekusi.
| Data media dikirim sebagai base64 dan dibatasi 12 MB.
*/

const MAX_OUTGOING_MEDIA_BYTES = 12 * 1024 * 1024;
const OUTGOING_MEDIA_TYPES = new Set([
  'image', 'video', 'audio', 'document', 'sticker'
]);

function decodeBase64Media(value) {
  const encoded = String(value || '').replace(/^data:[^,]+,/, '').trim();
  if (!encoded || encoded.length > Math.ceil(MAX_OUTGOING_MEDIA_BYTES * 4 / 3) + 16) {
    throw new Error('Data media kosong atau melebihi batas 12 MB.');
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new Error('Format base64 media tidak valid.');
  }
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > MAX_OUTGOING_MEDIA_BYTES) {
    throw new Error('Ukuran media harus antara 1 byte dan 12 MB.');
  }
  return buffer;
}

app.post('/api/whatsapp/send-message', userAuth, async (req, res) => {
  const targetNumber = normalizePhone(req.body?.targetNumber || req.body?.target || req.body?.number);
  const type = String(req.body?.type || 'text').toLowerCase();
  const caption = String(req.body?.caption || req.body?.text || '').trim().slice(0, 4000);

  if (!isValidPhone(targetNumber)) {
    return res.status(400).json({ error: 'Nomor tujuan harus 10–15 digit dan memakai kode negara.' });
  }
  if (!['text', ...OUTGOING_MEDIA_TYPES].includes(type)) {
    return res.status(400).json({ error: 'Tipe pesan tidak didukung oleh endpoint ini.' });
  }
  if (type === 'text' && !caption) {
    return res.status(400).json({ error: 'Isi pesan teks wajib diisi.' });
  }

  const session = sessions.get(req.user.uid);
  if (!session || session.state !== 'connected' || !session.socket) {
    return res.status(409).json({ error: 'WhatsApp pengirim belum CONNECTED.' });
  }
  if (Date.now() - session.lastSendAt < 8000) {
    return res.status(429).json({ error: 'Tunggu 8 detik sebelum mengirim pesan berikutnya.' });
  }

  try {
    const jid = `${targetNumber}@s.whatsapp.net`;
    let content;

    if (type === 'text') {
      content = { text: caption };
    } else {
      const buffer = decodeBase64Media(req.body?.data || req.body?.base64);
      const mimetype = String(req.body?.mimetype || '').toLowerCase().trim();
      const filename = String(req.body?.filename || 'file').replace(/[\\/\0-\x1f]/g, '_').slice(0, 120);
      const allowedMime = {
        image: /^image\/(jpeg|png|webp|gif)$/,
        video: /^video\/(mp4|3gpp|quicktime)$/,
        audio: /^audio\/(mpeg|mp4|ogg|wav|aac|amr|3gpp|webm)$/,
        document: /^(application\/(pdf|zip|msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation))|text\/plain)$/,
        sticker: /^image\/webp$/
      };
      if (!allowedMime[type].test(mimetype)) {
        return res.status(415).json({ error: `MIME type tidak sesuai untuk pesan ${type}.` });
      }

      if (type === 'image') content = { image: buffer, mimetype, caption };
      if (type === 'video') content = { video: buffer, mimetype, caption };
      if (type === 'audio') content = { audio: buffer, mimetype, ptt: req.body?.ptt === true };
      if (type === 'document') content = { document: buffer, mimetype, fileName: filename, caption };
      if (type === 'sticker') content = { sticker: buffer };
    }

    session.lastSendAt = Date.now();
    const result = await session.socket.sendMessage(jid, content);
    return res.json({
      ok: true,
      type,
      target: targetNumber,
      messageId: result?.key?.id || null,
      message: `Pesan ${type} berhasil dikirim.`
    });
  } catch (error) {
    logger.error({ err: error, uid: req.user.uid }, 'WhatsApp send-message failed');
    return res.status(400).json({ error: error?.message || 'Gagal mengirim pesan WhatsApp.' });
  }
});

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
      autoReply:
        publicAutoReplyDiagnostics(),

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

      // Removing an uploaded ZIP does not remove the built-in engine.
      botRuntime.installed =
        true;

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
| FZH STUDIO CLOUD CONNECTOR
|--------------------------------------------------------------------------
| Cloud desktop berjalan pada mesin Linux dedicated terpisah.
| Railway hanya menjadi API/auth gateway; tidak menjalankan GUI/GPU.
*/
const STUDIO_CLOUD_AGENT_URL = String(process.env.STUDIO_CLOUD_AGENT_URL || '').trim().replace(/\/$/, '');
const STUDIO_CLOUD_AGENT_KEY = String(process.env.STUDIO_CLOUD_AGENT_KEY || '');
const STUDIO_CLOUD_CONNECT_URL = String(process.env.STUDIO_CLOUD_CONNECT_URL || '').trim();
const STUDIO_CLOUD_TIMEOUT_MS = Math.max(3000, Math.min(15000, Number(process.env.STUDIO_CLOUD_TIMEOUT_MS || 8000)));

async function studioCloudRequest(endpoint, method = 'GET') {
  if (!STUDIO_CLOUD_AGENT_URL || !STUDIO_CLOUD_AGENT_KEY) {
    const error = new Error('Cloud Desktop belum dikonfigurasi pada Railway.');
    error.status = 503;
    throw error;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STUDIO_CLOUD_TIMEOUT_MS);
  try {
    const response = await fetch(`${STUDIO_CLOUD_AGENT_URL}${endpoint}`, {
      method,
      headers: { 'Authorization': `Bearer ${STUDIO_CLOUD_AGENT_KEY}`, 'Accept': 'application/json' },
      signal: controller.signal
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body.error || `Cloud Desktop merespons HTTP ${response.status}.`);
      error.status = response.status >= 500 ? 502 : response.status;
      throw error;
    }
    return body;
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeout = new Error('Cloud Desktop tidak merespons tepat waktu.');
      timeout.status = 504;
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/studio-cloud/status', userAuth, async (_req, res) => {
  try {
    const state = await studioCloudRequest('/health');
    res.json({ ok: true, configured: true, ...state,
      connectUrl: state.running && STUDIO_CLOUD_CONNECT_URL ? STUDIO_CLOUD_CONNECT_URL : null });
  } catch (error) {
    res.status(error.status || 502).json({ ok: false, configured: Boolean(STUDIO_CLOUD_AGENT_URL && STUDIO_CLOUD_AGENT_KEY), error: error.message });
  }
});

app.post('/api/studio-cloud/start', ownerOnly, async (_req, res) => {
  try {
    const state = await studioCloudRequest('/start', 'POST');
    res.json({ ok: true, ...state,
      connectUrl: STUDIO_CLOUD_CONNECT_URL || null });
  } catch (error) {
    res.status(error.status || 502).json({ ok: false, error: error.message });
  }
});

app.post('/api/studio-cloud/stop', ownerOnly, async (_req, res) => {
  try {
    const state = await studioCloudRequest('/stop', 'POST');
    res.json({ ok: true, ...state });
  } catch (error) {
    res.status(error.status || 502).json({ ok: false, error: error.message });
  }
});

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
      `Fzh Project WhatsApp API v2.1.0 listening on ${PORT}`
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

    console.log(
      `HFZZ AI auto-reply: enabled=${botRuntime.enabled}; installed=${botRuntime.installed}; worker=${new URL(FZHAI_ENDPOINT).origin}`
    );
    console.log(
      `FzhAI request: timeout=${FZHAI_TIMEOUT_MS}ms; retries=${FZHAI_RETRIES}`
    );
  }
);
