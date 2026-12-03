import express from 'express';
import cors from 'cors';
import admin from 'firebase-admin';
import {
  makeWASocket,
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
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || '')
  .trim()
  .toLowerCase();

const rawOrigins = [
  process.env.FRONTEND_ORIGINS,
  process.env.FRONTEND_ORIGIN
]
  .filter(Boolean)
  .join(',');

const FRONTEND_ORIGINS = rawOrigins
  .split(',')
  .map(x => x.trim().replace(/\/$/, ''))
  .filter(Boolean);

const SESSION_DIR = path.resolve(
  process.env.SESSION_DIR ||
  process.env.AUTH_DIR ||
  path.join(__dirname, 'data', 'auth')
);

const SERVICE_ACCOUNT_JSON =
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
  process.env.FIREBASE_SERVICE_ACCOUNT ||
  '';

const app = express();

app.disable('x-powered-by');

app.use(
  express.json({
    limit: '10kb'
  })
);

app.use(
  cors({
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

    methods: ['GET', 'POST', 'OPTIONS'],

    allowedHeaders: [
      'Content-Type',
      'Authorization'
    ]
  })
);


/* =========================================================
   FIREBASE
   ========================================================= */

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


/* =========================================================
   LOGGER
   ========================================================= */

const logger = pino({
  level: process.env.LOG_LEVEL || 'info'
});


/* =========================================================
   RUNTIME
   ========================================================= */

const runtime = {
  socket: null,

  state: 'idle',

  pairingCode: null,

  phone: null,

  message: 'Belum ada sesi WhatsApp.',

  pairingRequested: false,

  starting: false,

  lastSendAt: 0,

  authState: null,

  saveCreds: null,

  generation: 0,

  reconnectAttempts: 0,

  reconnectTimer: null,

  manualDisconnect: false,

  waWebVersion: null
};


/* =========================================================
   OWNER AUTH
   ========================================================= */

async function ownerOnly(req, res, next) {
  try {
    const header =
      req.headers.authorization || '';

    if (!header.startsWith('Bearer ')) {
      return res.status(401).json({
        error:
          'Token login website tidak ditemukan.'
      });
    }

    const token = header.slice(7);

    const decoded =
      await admin.auth().verifyIdToken(token);

    if (
      String(decoded.email || '')
        .toLowerCase() !== OWNER_EMAIL
    ) {
      return res.status(403).json({
        error:
          'Akses hanya untuk akun owner.'
      });
    }

    req.owner = decoded;

    return next();

  } catch {
    return res.status(401).json({
      error:
        'Sesi login tidak valid atau sudah kedaluwarsa. Login ulang.'
    });
  }
}


/* =========================================================
   PUBLIC STATUS
   ========================================================= */

function publicStatus() {
  return {
    ok: true,

    state: runtime.state,

    pairingCode:
      runtime.pairingCode,

    message:
      runtime.message,

    waWebVersion:
      runtime.waWebVersion
  };
}


/* =========================================================
   SOCKET GENERATION
   ========================================================= */

function isCurrent(generation, sock) {
  return (
    !runtime.manualDisconnect &&
    runtime.generation === generation &&
    runtime.socket === sock
  );
}


/* =========================================================
   RECONNECT
   ========================================================= */

function scheduleReconnect(
  generation,
  delayMs,
  reason
) {
  if (
    runtime.manualDisconnect ||
    generation !== runtime.generation ||
    runtime.reconnectTimer
  ) {
    return;
  }

  runtime.reconnectAttempts += 1;

  if (runtime.reconnectAttempts > 6) {
    runtime.state = 'disconnected';

    runtime.message =
      `WhatsApp belum berhasil tersambung setelah 6 percobaan. Penyebab terakhir: ${reason}. Coba CONNECT ulang.`;

    runtime.reconnectTimer = null;

    logger.error(
      { reason },
      'WhatsApp reconnect limit reached'
    );

    return;
  }

  runtime.state = 'connecting';

  runtime.message =
    `WhatsApp menyambungkan ulang sesi (${runtime.reconnectAttempts}/6)…`;

  const wait = Math.min(
    delayMs *
      (2 ** (runtime.reconnectAttempts - 1)),
    15000
  );

  logger.warn(
    {
      reason,
      attempt: runtime.reconnectAttempts,
      wait
    },
    'Scheduling WhatsApp reconnect'
  );

  runtime.reconnectTimer =
    setTimeout(async () => {
      runtime.reconnectTimer = null;

      if (
        runtime.manualDisconnect ||
        generation !== runtime.generation ||
        !runtime.authState ||
        !runtime.saveCreds
      ) {
        return;
      }

      try {
        await openSocket(
          runtime.phone,
          runtime.authState,
          runtime.saveCreds
        );

      } catch (error) {
        logger.error(
          { err: error },
          'WhatsApp reconnect failed'
        );

        if (
          runtime.generation === generation
        ) {
          runtime.state = 'disconnected';

          runtime.message =
            `Gagal menyambungkan ulang: ${error?.message || 'kesalahan tidak diketahui'}`;
        }
      }
    }, wait);
}


/* =========================================================
   WHATSAPP WEB VERSION
   ========================================================= */

async function resolveCurrentWhatsAppWebVersion() {
  const result =
    await fetchLatestWaWebVersion({
      timeout: 10000,

      maxRedirects: 5,

      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',

        'Accept':
          'text/javascript, application/javascript, */*;q=0.1',

        'Accept-Language':
          'en-US,en;q=0.9',

        'Sec-Fetch-Dest':
          'serviceworker',

        'Sec-Fetch-Mode':
          'same-origin',

        'Sec-Fetch-Site':
          'same-origin'
      }
    });

  if (
    !result?.isLatest ||
    !Array.isArray(result.version) ||
    result.version.length !== 3
  ) {
    const detail =
      result?.error?.message ||
      result?.error?.toString?.() ||
      'client_revision tidak ditemukan';

    throw new Error(
      `Backend gagal membaca versi WhatsApp Web terbaru: ${detail}. Coba lagi setelah beberapa saat.`
    );
  }

  runtime.waWebVersion =
    result.version.join('.');

  logger.info(
    {
      waWebVersion:
        runtime.waWebVersion
    },
    'Resolved live WhatsApp Web version'
  );

  return result.version;
}


/* =========================================================
   OPEN SOCKET
   ========================================================= */

async function openSocket(
  phoneNumber,
  authState,
  saveCreds
) {
  const generation =
    ++runtime.generation;

  runtime.authState = authState;

  runtime.saveCreds =
    saveCreds;

  runtime.phone =
    phoneNumber;

  runtime.message =
    'Memeriksa versi WhatsApp Web terbaru…';

  const waVersion =
    await resolveCurrentWhatsAppWebVersion();

  if (
    runtime.generation !== generation ||
    runtime.manualDisconnect
  ) {
    return null;
  }

  runtime.message =
    `Membuka koneksi WhatsApp Web versi ${runtime.waWebVersion}…`;

  const sock =
    makeWASocket({
      version: waVersion,

      auth: authState,

      logger,

      markOnlineOnConnect: false,

      syncFullHistory: false
    });

  runtime.socket = sock;

  sock.ev.on(
    'creds.update',
    saveCreds
  );

  sock.ev.on(
    'connection.update',
    async ({
      connection,
      qr,
      lastDisconnect
    }) => {
      if (
        runtime.generation !== generation ||
        runtime.manualDisconnect
      ) {
        return;
      }

      /* -----------------------------------------------
         PAIRING
         ----------------------------------------------- */

      if (
        qr &&
        !sock.authState.creds.registered &&
        !runtime.pairingRequested
      ) {
        runtime.pairingRequested = true;

        try {
          const code =
            await sock.requestPairingCode(
              phoneNumber
            );

          if (
            !isCurrent(
              generation,
              sock
            )
          ) {
            return;
          }

          runtime.pairingCode =
            String(code);

          runtime.state =
            'pairing';

          runtime.message =
            'Kode pairing diterima dari WhatsApp. Masukkan pada menu Perangkat Tertaut → Tautkan dengan nomor telepon.';

          logger.info(
            {
              phoneLast4:
                phoneNumber.slice(-4)
            },
            'WhatsApp pairing code generated'
          );

        } catch (error) {
          if (
            !isCurrent(
              generation,
              sock
            )
          ) {
            return;
          }

          runtime.state =
            'disconnected';

          runtime.message =
            `WhatsApp gagal membuat kode pairing: ${error?.message || 'kesalahan tidak diketahui'}`;

          runtime.pairingCode =
            null;

          runtime.socket =
            null;

          logger.error(
            { err: error },
            'WhatsApp pairing code generation failed'
          );
        }
      }


      /* -----------------------------------------------
         CONNECTED
         ----------------------------------------------- */

      if (connection === 'open') {
        if (
          !isCurrent(
            generation,
            sock
          )
        ) {
          return;
        }

        runtime.state =
          'connected';

        runtime.pairingCode =
          null;

        runtime.reconnectAttempts =
          0;

        runtime.pairingRequested =
          false;

        runtime.message =
          'WhatsApp berhasil terhubung.';

        logger.info(
          {
            phoneLast4:
              String(phoneNumber || '')
                .slice(-4)
          },
          'WhatsApp connection opened'
        );

        return;
      }


      /* -----------------------------------------------
         CLOSED
         ----------------------------------------------- */

      if (connection === 'close') {
        if (
          !isCurrent(
            generation,
            sock
          )
        ) {
          return;
        }

        const error =
          lastDisconnect?.error;

        const statusCode =
          error?.output?.statusCode ??
          error?.statusCode ??
          'unknown';

        const detail =
          error?.message ||
          error?.output?.payload?.message ||
          'Tidak ada detail dari WhatsApp.';

        runtime.socket =
          null;

        runtime.pairingCode =
          null;

        runtime.pairingRequested =
          false;

        logger.warn(
          {
            statusCode,
            detail
          },
          'WhatsApp connection closed'
        );


        if (
          statusCode ===
          DisconnectReason.loggedOut
        ) {
          runtime.state =
            'disconnected';

          runtime.message =
            'Sesi WhatsApp telah logout dari perangkat tertaut. Tekan CONNECT untuk menautkan ulang.';

          runtime.phone =
            null;

          return;
        }


        if (
          statusCode ===
          DisconnectReason.restartRequired
        ) {
          runtime.state =
            'connecting';

          runtime.message =
            'Perangkat berhasil ditautkan. WhatsApp sedang menyelesaikan koneksi…';

          scheduleReconnect(
            generation,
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


        if (
          !permanent &&
          runtime.reconnectAttempts < 6
        ) {
          scheduleReconnect(
            generation,
            1000,
            `kode ${statusCode}: ${detail}`
          );

        } else {
          runtime.state =
            'disconnected';

          runtime.message =
            Number(statusCode) === 405
              ? `WhatsApp menolak handshake koneksi (405). Versi Web yang dipakai backend: ${runtime.waWebVersion || 'tidak terdeteksi'}. Detail: ${detail}`
              : `Koneksi WhatsApp ditutup oleh server (kode ${statusCode}). ${detail}`;
        }
      }
    }
  );

  return sock;
}


/* =========================================================
   START PAIRING
   ========================================================= */

async function startPairing(
  phoneNumber
) {
  if (runtime.starting) {
    throw new Error(
      'Permintaan koneksi sedang diproses. Tunggu sebentar.'
    );
  }

  if (
    runtime.socket &&
    [
      'connecting',
      'pairing',
      'connected'
    ].includes(runtime.state)
  ) {
    if (
      runtime.phone === phoneNumber
    ) {
      return publicStatus();
    }

    throw new Error(
      'Sesi WhatsApp lain masih aktif. Putuskan sesi terlebih dahulu.'
    );
  }

  runtime.starting = true;

  runtime.manualDisconnect =
    false;

  runtime.state =
    'connecting';

  runtime.message =
    'Membuka koneksi ke WhatsApp…';

  runtime.pairingCode =
    null;

  runtime.phone =
    phoneNumber;

  runtime.pairingRequested =
    false;

  runtime.reconnectAttempts =
    0;

  if (runtime.reconnectTimer) {
    clearTimeout(
      runtime.reconnectTimer
    );
  }

  runtime.reconnectTimer =
    null;

  try {
    await fs.mkdir(
      SESSION_DIR,
      {
        recursive: true
      }
    );

    const {
      state,
      saveCreds
    } =
      await useMultiFileAuthState(
        SESSION_DIR
      );

    await openSocket(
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
              runtime.pairingCode ||
              runtime.state ===
                'connected'
            ) {
              clearInterval(timer);

              resolve(
                publicStatus()
              );

            } else if (
              runtime.state ===
              'disconnected'
            ) {
              clearInterval(timer);

              reject(
                new Error(
                  runtime.message
                )
              );

            } else if (
              Date.now() -
                startedAt >
              45000
            ) {
              clearInterval(timer);

              reject(
                new Error(
                  'WhatsApp belum memberikan kode pairing dalam 45 detik. Periksa Railway Logs untuk detail koneksi, lalu coba lagi.'
                )
              );
            }
          }, 250);
        }
      );
  } catch (error) {
    runtime.socket =
      null;

    runtime.state =
      'disconnected';

    runtime.pairingCode =
      null;

    runtime.message =
      error?.message ||
      'Gagal memulai koneksi WhatsApp.';

    throw error;

  } finally {
    runtime.starting =
      false;
  }
}


/* =========================================================
   BASIC ROUTES
   ========================================================= */

app.get(
  '/',
  (_req, res) =>
    res.json({
      ok: true,
      service:
        'Fzh Project WhatsApp API',
      version:
        '1.3.0',
      waWebVersion:
        runtime.waWebVersion
    })
);

app.get(
  '/health',
  (_req, res) =>
    res.json({
      ok: true,
      service:
        'Fzh Project WhatsApp API',
      version:
        '1.3.0',
      waWebVersion:
        runtime.waWebVersion
    })
);

app.get(
  '/api/whatsapp/status',
  ownerOnly,
  (_req, res) =>
    res.json(
      publicStatus()
    )
);


/* =========================================================
   PAIRING
   ========================================================= */

const pairHandler =
  async (req, res) => {
    const phoneNumber =
      String(
        req.body?.phoneNumber ||
        req.body?.number ||
        ''
      ).replace(/\D/g, '');

    if (
      !/^\d{10,15}$/.test(
        phoneNumber
      )
    ) {
      return res.status(400).json({
        error:
          'Nomor harus 10–15 digit dan menyertakan kode negara. Contoh Indonesia: 6281234567890.'
      });
    }

    try {
      return res.json(
        await startPairing(
          phoneNumber
        )
      );

    } catch (error) {
      return res.status(502).json({
        error:
          error.message ||
          'Tidak dapat membuat pairing.'
      });
    }
  };

app.post(
  [
    '/api/whatsapp/connect',
    '/api/whatsapp/pair'
  ],
  ownerOnly,
  pairHandler
);


/* =========================================================
   SAFE TEST TYPES
   ========================================================= */

const SAFE_TEST_TYPES = {
  crashinvis: {
    label: 'CRASH INVIS',
    id: 'crashinvis'
  },

  delaycrash: {
    label: 'DELAY CRASH',
    id: 'delaycrash'
  },

  megaCrashFusion: {
    label: 'MEGA CRASH FUSION',
    id: 'megaCrashFusion'
  },

  FrezeNewCrash: {
    label: 'FREEZE NEW CRASH',
    id: 'FrezeNewCrash'
  },

  forceClick: {
    label: 'FORCE CLICK',
    id: 'forceClick'
  },

  CAllUi: {
    label: 'CAllUi',
    id: 'CAllUi'
  },

  CAllUinew: {
    label: 'CAllUinew',
    id: 'CAllUinew'
  },

  DELAY: {
    label: 'DELAY',
    id: 'DELAY'
  },

  DELAYCOROUSEL: {
    label: 'DELAYCOROUSEL',
    id: 'DELAYCOROUSEL'
  },

  DELAYCRASHNEW: {
    label: 'DELAYCRASHNEW',
    id: 'DELAYCRASHNEW'
  },

  DELAYDURATION: {
    label: 'DELAYDURATION',
    id: 'DELAYDURATION'
  },

  DOCUSQL: {
    label: 'DOCUSQL',
    id: 'DOCUSQL'
  },

  FORCECLICK: {
    label: 'FORCECLICK',
    id: 'FORCECLICK'
  },

  FORCEEXPIRE: {
    label: 'FORCEEXPIRE',
    id: 'FORCEEXPIRE'
  },

  FORCENEW: {
    label: 'FORCENEW',
    id: 'FORCENEW'
  },

  UiNEW: {
    label: 'UiNEW',
    id: 'UiNEW'
  }
};


/* =========================================================
   SEND TYPE
   ========================================================= */

const sendTypeHandler =
  async (req, res) => {
    const targetNumber =
      String(
        req.body?.targetNumber ||
        req.body?.target ||
        req.body?.number ||
        ''
      ).replace(/\D/g, '');

    const bugType =
      String(
        req.body?.bugType ||
        req.body?.type ||
        ''
      ).trim();

    const selected =
      SAFE_TEST_TYPES[bugType];


    /* TARGET */

    if (
      !/^\d{10,15}$/.test(
        targetNumber
      )
    ) {
      return res.status(400).json({
        error:
          'TARGET NUMBER harus 10–15 digit dan memakai kode negara.'
      });
    }


    /* TYPE */

    if (!selected) {
      return res.status(400).json({
        error:
          'BUG TYPE tidak dikenal. Pilih salah satu tipe yang tersedia.'
      });
    }


    /* CONNECTION */

    if (
      runtime.state !==
        'connected' ||
      !runtime.socket
    ) {
      return res.status(409).json({
        error:
          'WhatsApp pengirim belum CONNECTED. Selesaikan pairing terlebih dahulu.'
      });
    }


    /* RATE LIMIT */

    if (
      Date.now() -
        runtime.lastSendAt <
      8000
    ) {
      return res.status(429).json({
        error:
          'Tunggu 8 detik sebelum mengirim lagi.'
      });
    }


    try {
      runtime.lastSendAt =
        Date.now();

      const jid =
        `${targetNumber}@s.whatsapp.net`;


      /*
       * Data tipe disimpan sebagai data biasa.
       * Tidak ada kode yang dieksekusi pada
       * perangkat penerima.
       */

      const testData = {
        project:
          'Fzh Project',

        mode:
          'SAFE_TEST',

        type:
          selected.id,

        label:
          selected.label,

        executable:
          false,

        timestamp:
          new Date().toISOString()
      };


      const message = [
        'Fzh Project · Uji Tipe',
        '',
        `Tipe: ${selected.label}`,
        `ID: ${selected.id}`,
        '',
        'Data uji berhasil dikirim.',
        'Mode: SAFE_TEST',
        'Executable: false'
      ].join('\n');


      const result =
        await runtime.socket.sendMessage(
          jid,
          {
            text: message
          }
        );


      return res.json({
        ok: true,

        target:
          targetNumber,

        bugType,

        type:
          selected.id,

        label:
          selected.label,

        executable:
          false,

        testData,

        messageId:
          result?.key?.id ||
          null
      });

    } catch (error) {
      logger.error(
        {
          err: error
        },
        'WhatsApp test notification send failed'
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
  ownerOnly,
  sendTypeHandler
);


/* =========================================================
   DISCONNECT
   ========================================================= */

app.post(
  '/api/whatsapp/disconnect',
  ownerOnly,
  async (_req, res) => {
    runtime.manualDisconnect =
      true;

    runtime.generation += 1;

    if (runtime.reconnectTimer) {
      clearTimeout(
        runtime.reconnectTimer
      );
    }

    runtime.reconnectTimer =
      null;

    const socket =
      runtime.socket;

    runtime.socket =
      null;

    runtime.state =
      'disconnected';

    runtime.pairingCode =
      null;

    runtime.phone =
      null;

    runtime.pairingRequested =
      false;

    runtime.authState =
      null;

    runtime.saveCreds =
      null;

    runtime.message =
      'Memutuskan sesi WhatsApp…';


    if (socket) {
      try {
        await socket.logout();
      } catch {
        try {
          socket.end(undefined);
        } catch {}
      }
    }


    try {
      await fs.rm(
        SESSION_DIR,
        {
          recursive: true,
          force: true
        }
      );

      runtime.message =
        'Sesi WhatsApp diputus dan data autentikasi pada backend dihapus.';

      return res.json(
        publicStatus()
      );

    } catch (error) {
      runtime.message =
        `Gagal menghapus sesi autentikasi: ${error.message}`;

      return res.status(500).json({
        error:
          runtime.message
      });
    }
  }
);


/* =========================================================
   404
   ========================================================= */

app.use(
  (req, res) =>
    res.status(404).json({
      error:
        `Endpoint tidak ditemukan: ${req.method} ${req.path}. Pastikan server.js terbaru sudah di-deploy di Railway.`
    })
);


/* =========================================================
   ERROR HANDLER
   ========================================================= */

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
        error.message ||
        'Permintaan ditolak.'
    });
  }
);


/* =========================================================
   SERVER
   ========================================================= */

app.listen(
  PORT,
  '0.0.0.0',
  () => {
    console.log(
      `Fzh Project WhatsApp API v1.3.0 listening on ${PORT}; session directory: ${SESSION_DIR}`
    );
  }
);
