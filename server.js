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
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(
  fileURLToPath(import.meta.url)
);

const PORT = Number(
  process.env.PORT || 3000
);

const OWNER_EMAIL = String(
  process.env.OWNER_EMAIL || ''
)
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
  path.join(
    __dirname,
    'data',
    'auth'
  )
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
    origin(origin, callback) {
      if (
        !origin ||
        FRONTEND_ORIGINS.length === 0 ||
        FRONTEND_ORIGINS.includes(
          origin.replace(/\/$/, '')
        )
      ) {
        return callback(null, true);
      }

      return callback(
        new Error(
          `Origin tidak diizinkan: ${origin}`
        )
      );
    },

    methods: [
      'GET',
      'POST',
      'OPTIONS'
    ],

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
    JSON.parse(
      SERVICE_ACCOUNT_JSON
    );

  admin.initializeApp({
    credential:
      admin.credential.cert(
        serviceAccount
      )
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
  level:
    process.env.LOG_LEVEL ||
    'info'
});


/* =========================================================
   RUNTIME
   ========================================================= */

const runtime = {
  socket: null,

  state: 'idle',

  pairingCode: null,

  phone: null,

  message:
    'Belum ada sesi WhatsApp.',

  starting: false,

  pairingInProgress: false,

  pairingGeneration: 0,

  lastPairingAttemptAt: 0,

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

async function ownerOnly(
  req,
  res,
  next
) {
  try {
    const header =
      req.headers.authorization ||
      '';

    if (
      !header.startsWith(
        'Bearer '
      )
    ) {
      return res.status(401).json({
        error:
          'Token login website tidak ditemukan.'
      });
    }

    const token =
      header.slice(7);

    const decoded =
      await admin
        .auth()
        .verifyIdToken(token);

    const email =
      String(
        decoded.email || ''
      ).toLowerCase();

    if (
      email !== OWNER_EMAIL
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
   PHONE NORMALIZATION
   ========================================================= */

function normalizePhoneNumber(
  value
) {
  let number = String(
    value || ''
  ).replace(
    /\D/g,
    ''
  );

  if (
    number.startsWith('0')
  ) {
    number =
      '62' +
      number.slice(1);
  }

  return number;
}

function isValidPhoneNumber(
  number
) {
  return /^\d{10,15}$/.test(
    number
  );
}


/* =========================================================
   PUBLIC STATUS
   ========================================================= */

function publicStatus() {
  return {
    ok: true,

    state:
      runtime.state,

    pairingCode:
      runtime.pairingCode,

    phone:
      runtime.phone,

    message:
      runtime.message,

    pairingInProgress:
      runtime.pairingInProgress,

    waWebVersion:
      runtime.waWebVersion
  };
}


/* =========================================================
   CURRENT SOCKET
   ========================================================= */

function isCurrent(
  generation,
  socket
) {
  return (
    !runtime.manualDisconnect &&
    runtime.generation ===
      generation &&
    runtime.socket ===
      socket
  );
}


/* =========================================================
   VERSION CONFIGURATION
   ========================================================= */

function getConfiguredVersion() {
  const raw =
    String(
      process.env.WA_WEB_VERSION ||
      ''
    ).trim();

  if (!raw) {
    return null;
  }

  const parts =
    raw
      .split('.')
      .map(Number);

  if (
    parts.length !== 3 ||
    parts.some(
      value =>
        !Number.isInteger(
          value
        )
    )
  ) {
    logger.warn(
      {
        value: raw
      },
      'WA_WEB_VERSION tidak valid; menggunakan versi bawaan Baileys'
    );

    return null;
  }

  return parts;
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
    generation !==
      runtime.generation ||
    runtime.reconnectTimer
  ) {
    return;
  }

  runtime.reconnectAttempts += 1;

  if (
    runtime.reconnectAttempts >
    6
  ) {
    runtime.state =
      'disconnected';

    runtime.message =
      `WhatsApp belum berhasil tersambung setelah 6 percobaan. Penyebab terakhir: ${reason}. Tekan CONNECT untuk mencoba lagi.`;

    runtime.reconnectTimer =
      null;

    logger.error(
      {
        reason
      },
      'WhatsApp reconnect limit reached'
    );

    return;
  }

  runtime.state =
    'connecting';

  runtime.message =
    `WhatsApp menyambungkan ulang sesi (${runtime.reconnectAttempts}/6)…`;

  const wait =
    Math.min(
      delayMs *
        (
          2 **
          (
            runtime.reconnectAttempts -
            1
          )
        ),
      15000
    );

  logger.warn(
    {
      reason,
      attempt:
        runtime.reconnectAttempts,
      wait
    },
    'Scheduling WhatsApp reconnect'
  );

  runtime.reconnectTimer =
    setTimeout(
      async () => {
        runtime.reconnectTimer =
          null;

        if (
          runtime.manualDisconnect ||
          generation !==
            runtime.generation ||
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
            {
              err: error
            },
            'WhatsApp reconnect failed'
          );

          if (
            runtime.generation ===
            generation
          ) {
            runtime.state =
              'disconnected';

            runtime.message =
              `Gagal menyambungkan ulang: ${
                error?.message ||
                'kesalahan tidak diketahui'
              }`;
          }
        }
      },
      wait
    );
}


/* =========================================================
   REQUEST PAIRING CODE
   ========================================================= */

async function requestPairingCode(
  socket,
  phoneNumber,
  authState,
  generation
) {
  if (
    !socket ||
    !isCurrent(
      generation,
      socket
    )
  ) {
    throw new Error(
      'Socket WhatsApp belum siap.'
    );
  }

  /*
   * PENTING:
   * Gunakan authState.creds, bukan socket.authState.
   */

  if (
    authState?.creds?.registered
  ) {
    throw new Error(
      'Sesi WhatsApp ini sudah terdaftar.'
    );
  }

  if (
    runtime.pairingInProgress
  ) {
    return runtime.pairingCode;
  }

  const now = Date.now();

  if (
    now -
      runtime.lastPairingAttemptAt <
    5000
  ) {
    throw new Error(
      'Tunggu beberapa detik sebelum meminta kode pairing baru.'
    );
  }

  runtime.pairingInProgress =
    true;

  runtime.pairingGeneration =
    generation;

  runtime.lastPairingAttemptAt =
    now;

  try {
    logger.info(
      {
        phoneLast4:
          phoneNumber.slice(-4)
      },
      'Menunggu socket siap untuk pairing code'
    );

    /*
     * Beri waktu socket menyelesaikan
     * proses awal sebelum request pairing.
     */

    await new Promise(
      resolve =>
        setTimeout(
          resolve,
          1500
        )
    );

    if (
      !isCurrent(
        generation,
        socket
      )
    ) {
      throw new Error(
        'Socket tertutup sebelum pairing code diminta.'
      );
    }

    if (
      authState?.creds?.registered
    ) {
      return null;
    }

    logger.info(
      {
        phoneLast4:
          phoneNumber.slice(-4)
      },
      'Meminta WhatsApp pairing code'
    );

    const code =
      await Promise.race([
        socket.requestPairingCode(
          phoneNumber
        ),

        new Promise(
          (_, reject) => {
            setTimeout(
              () => {
                reject(
                  new Error(
                    'Timeout: WhatsApp tidak memberikan kode pairing dalam 30 detik.'
                  )
                );
              },
              30000
            );
          }
        )
      ]);

    if (
      !code ||
      !String(code).trim()
    ) {
      throw new Error(
        'WhatsApp tidak mengembalikan kode pairing.'
      );
    }

    if (
      !isCurrent(
        generation,
        socket
      )
    ) {
      throw new Error(
        'Socket pairing sudah tidak aktif.'
      );
    }

    runtime.pairingCode =
      String(code);

    runtime.state =
      'pairing';

    runtime.message =
      'Kode pairing tersedia. Masukkan kode tersebut di WhatsApp → Perangkat Tertaut → Tautkan dengan nomor telepon.';

    logger.info(
      {
        phoneLast4:
          phoneNumber.slice(-4)
      },
      'WhatsApp pairing code berhasil dibuat'
    );

    return runtime.pairingCode;

  } finally {
    runtime.pairingInProgress =
      false;
  }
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

  runtime.authState =
    authState;

  runtime.saveCreds =
    saveCreds;

  runtime.phone =
    phoneNumber;

  runtime.message =
    'Membuka koneksi WhatsApp…';

  runtime.pairingCode =
    null;

  runtime.pairingInProgress =
    false;

  const configuredVersion =
    getConfiguredVersion();

  if (
    configuredVersion
  ) {
    runtime.waWebVersion =
      configuredVersion.join('.');

    logger.info(
      {
        waWebVersion:
          runtime.waWebVersion
      },
      'Using configured WhatsApp Web version'
    );

  } else {
    runtime.waWebVersion =
      null;

    logger.info(
      'Using Baileys default WhatsApp Web version'
    );
  }

  if (
    runtime.generation !==
      generation ||
    runtime.manualDisconnect
  ) {
    return null;
  }

  const socketOptions = {
    auth:
      authState,

    logger,

    markOnlineOnConnect:
      false,

    syncFullHistory:
      false,

    connectTimeoutMs:
      60000,

    defaultQueryTimeoutMs:
      60000,

    keepAliveIntervalMs:
      30000
  };

  if (
    configuredVersion
  ) {
    socketOptions.version =
      configuredVersion;
  }

  const sock =
    makeWASocket(
      socketOptions
    );

  runtime.socket =
    sock;

  runtime.state =
    'connecting';

  runtime.message =
    'Socket WhatsApp dibuat. Menunggu koneksi WhatsApp…';

  sock.ev.on(
    'creds.update',
    saveCreds
  );

  sock.ev.on(
    'connection.update',
    async update => {
      if (
        runtime.generation !==
          generation ||
        runtime.manualDisconnect
      ) {
        return;
      }

      const {
        connection,
        qr,
        lastDisconnect
      } = update;

      logger.info(
        {
          connection:
            connection || '-',
          hasQR:
            Boolean(qr)
        },
        'WhatsApp connection.update'
      );

      /* ---------------------------------------------
         CONNECTING
         --------------------------------------------- */

      if (
        connection ===
        'connecting'
      ) {
        runtime.state =
          'connecting';

        runtime.message =
          'WhatsApp sedang membuka koneksi…';

        /*
         * Hanya satu request untuk socket ini.
         */

        if (
          !authState.creds.registered &&
          !runtime.pairingCode &&
          !runtime.pairingInProgress
        ) {
          try {
            await requestPairingCode(
              sock,
              phoneNumber,
              authState,
              generation
            );

          } catch (error) {
            if (
              isCurrent(
                generation,
                sock
              )
            ) {
              runtime.message =
                `Belum bisa mendapatkan kode pairing: ${
                  error?.message ||
                  'Connection Closed'
                }`;

              logger.warn(
                {
                  err:
                    error?.message ||
                    error
                },
                'Pairing code request failed'
              );
            }
          }
        }
      }

      /* ---------------------------------------------
         QR FALLBACK
         --------------------------------------------- */

      if (
        qr &&
        !authState.creds.registered &&
        !runtime.pairingCode &&
        !runtime.pairingInProgress
      ) {
        try {
          await requestPairingCode(
            sock,
            phoneNumber,
            authState,
            generation
          );

        } catch (error) {
          if (
            isCurrent(
              generation,
              sock
            )
          ) {
            runtime.message =
              `Kode pairing belum tersedia: ${
                error?.message ||
                'Connection Closed'
              }`;

            logger.warn(
              {
                err:
                  error?.message ||
                  error
              },
              'QR fallback pairing request failed'
            );
          }
        }
      }

      /* ---------------------------------------------
         OPEN
         --------------------------------------------- */

      if (
        connection ===
        'open'
      ) {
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

        runtime.pairingInProgress =
          false;

        runtime.reconnectAttempts =
          0;

        runtime.message =
          'WhatsApp berhasil terhubung.';

        logger.info(
          {
            phoneLast4:
              phoneNumber.slice(-4)
          },
          'WhatsApp connection opened'
        );

        return;
      }

      /* ---------------------------------------------
         CLOSE
         --------------------------------------------- */

      if (
        connection ===
        'close'
      ) {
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
          error?.output
            ?.statusCode ??
          error?.statusCode ??
          'unknown';

        const detail =
          error?.message ||
          error?.output
            ?.payload
            ?.message ||
          'Tidak ada detail dari WhatsApp.';

        runtime.socket =
          null;

        runtime.pairingCode =
          null;

        runtime.pairingInProgress =
          false;

        logger.warn(
          {
            statusCode,
            detail
          },
          'WhatsApp connection closed'
        );

        /* -----------------------------------------
           LOGGED OUT
           ----------------------------------------- */

        if (
          statusCode ===
          DisconnectReason.loggedOut
        ) {
          runtime.state =
            'disconnected';

          runtime.message =
            'Sesi WhatsApp telah logout. Tekan CONNECT untuk menautkan ulang.';

          runtime.phone =
            null;

          return;
        }

        /* -----------------------------------------
           CONNECTION REPLACED
           ----------------------------------------- */

        if (
          statusCode ===
          DisconnectReason.connectionReplaced
        ) {
          runtime.state =
            'disconnected';

          runtime.message =
            'Sesi WhatsApp digantikan oleh koneksi lain.';

          return;
        }

        /* -----------------------------------------
           BAD SESSION
           ----------------------------------------- */

        if (
          statusCode ===
          DisconnectReason.badSession
        ) {
          runtime.state =
            'disconnected';

          runtime.message =
            'Sesi WhatsApp tidak valid. Hapus sesi lama lalu lakukan pairing ulang.';

          return;
        }

        /* -----------------------------------------
           RESTART REQUIRED
           ----------------------------------------- */

        if (
          statusCode ===
          DisconnectReason.restartRequired
        ) {
          runtime.state =
            'connecting';

          runtime.message =
            'WhatsApp meminta koneksi dimulai ulang. Menyambungkan kembali…';

          scheduleReconnect(
            generation,
            1000,
            `restartRequired (${statusCode})`
          );

          return;
        }

        /* -----------------------------------------
           MULTI DEVICE
           ----------------------------------------- */

        if (
          statusCode ===
          DisconnectReason.multideviceMismatch
        ) {
          runtime.state =
            'disconnected';

          runtime.message =
            'Sesi WhatsApp tidak cocok dengan mode perangkat. Silakan pairing ulang.';

          return;
        }

        /* -----------------------------------------
           OTHER
           ----------------------------------------- */

        scheduleReconnect(
          generation,
          1000,
          `kode ${statusCode}: ${detail}`
        );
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
  if (
    runtime.starting
  ) {
    throw new Error(
      'Permintaan koneksi sedang diproses. Tunggu sebentar.'
    );
  }

  if (
    runtime.socket &&
    runtime.state ===
      'connected'
  ) {
    return publicStatus();
  }

  if (
    runtime.socket &&
    runtime.phone ===
      phoneNumber &&
    (
      runtime.state ===
        'connecting' ||
      runtime.state ===
        'pairing'
    )
  ) {
    return publicStatus();
  }

  runtime.starting =
    true;

  runtime.manualDisconnect =
    false;

  try {
    /*
     * Pastikan direktori session tersedia.
     */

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

    runtime.authState =
      state;

    runtime.saveCreds =
      saveCreds;

    /*
     * Jika session sudah terdaftar,
     * coba koneksikan session tersebut.
     */

    if (
      state.creds.registered
    ) {
      runtime.message =
        'Session WhatsApp ditemukan. Menghubungkan session lama…';

      await openSocket(
        phoneNumber,
        state,
        saveCreds
      );

      return publicStatus();
    }

    /*
     * Session belum terdaftar.
     * Buat socket baru dan pairing.
     */

    await openSocket(
      phoneNumber,
      state,
      saveCreds
    );

    /*
     * Tunggu maksimal 35 detik
     * agar endpoint tidak menggantung selamanya.
     */

    const startedAt =
      Date.now();

    while (
      Date.now() -
        startedAt <
      35000
    ) {
      if (
        runtime.pairingCode
      ) {
        break;
      }

      if (
        runtime.state ===
        'connected'
      ) {
        break;
      }

      if (
        runtime.state ===
        'disconnected'
      ) {
        break;
      }

      await new Promise(
        resolve =>
          setTimeout(
            resolve,
            500
          )
      );
    }

    return publicStatus();

  } finally {
    runtime.starting =
      false;
  }
}


/* =========================================================
   HEALTH
   ========================================================= */

app.get(
  '/',
  (req, res) => {
    res.json({
      ok: true,

      service:
        'WhatsApp Backend',

      status:
        runtime.state,

      message:
        runtime.message
    });
  }
);


/* =========================================================
   STATUS
   ========================================================= */

app.get(
  '/api/whatsapp/status',
  ownerOnly,
  (req, res) => {
    return res.json(
      publicStatus()
    );
  }
);


/* =========================================================
   PAIR STATUS
   ========================================================= */

app.get(
  '/api/whatsapp/pair/status',
  ownerOnly,
  (req, res) => {
    return res.json(
      publicStatus()
    );
  }
);


/* =========================================================
   CONNECT / PAIR
   ========================================================= */

app.post(
  '/api/whatsapp/connect',
  ownerOnly,
  async (req, res) => {
    try {
      const rawPhone =
        req.body?.phone;

      const phoneNumber =
        normalizePhoneNumber(
          rawPhone
        );

      if (
        !isValidPhoneNumber(
          phoneNumber
        )
      ) {
        return res.status(400).json({
          error:
            'Nomor WhatsApp tidak valid. Gunakan format 628xxxxxxxxxx.'
        });
      }

      const result =
        await startPairing(
          phoneNumber
        );

      return res.json(
        result
      );

    } catch (error) {
      logger.error(
        {
          err:
            error?.message ||
            error
        },
        'WhatsApp connect failed'
      );

      return res.status(500).json({
        error:
          error?.message ||
          'Gagal menghubungkan WhatsApp.',

        ...publicStatus()
      });
    }
  }
);


/* =========================================================
   PAIR ENDPOINT
   ========================================================= */

app.post(
  '/api/whatsapp/pair',
  ownerOnly,
  async (req, res) => {
    try {
      const rawPhone =
        req.body?.phone;

      const phoneNumber =
        normalizePhoneNumber(
          rawPhone
        );

      if (
        !isValidPhoneNumber(
          phoneNumber
        )
      ) {
        return res.status(400).json({
          error:
            'Nomor WhatsApp tidak valid. Gunakan format 628xxxxxxxxxx.'
        });
      }

      const result =
        await startPairing(
          phoneNumber
        );

      return res.json(
        result
      );

    } catch (error) {
      logger.error(
        {
          err:
            error?.message ||
            error
        },
        'WhatsApp pairing failed'
      );

      return res.status(500).json({
        error:
          error?.message ||
          'Gagal mendapatkan kode pairing.',

        ...publicStatus()
      });
    }
  }
);


/* =========================================================
   SAFE TEST MESSAGE
   ========================================================= */

const SAFE_TEST_TYPES = new Set([
  'normal',
  'test',
  'ping',
  'delay-test',
  'crashinvis',
  'delaycrash',
  'megaCrashFusion'
]);


/*
 * Semua tipe di atas tetap dikirim sebagai
 * teks biasa untuk pengujian.
 *
 * Tidak ada payload berbahaya atau data
 * yang dirancang untuk membuat aplikasi
 * penerima crash/freeze.
 */

function buildSafeTestMessage(
  type,
  message
) {
  const cleanMessage =
    String(
      message || ''
    ).trim();

  if (
    cleanMessage
  ) {
    return cleanMessage;
  }

  switch (type) {
    case 'ping':
      return 'Test ping dari WhatsApp Backend.';

    case 'delay-test':
      return 'Test delay aman dari WhatsApp Backend.';

    case 'crashinvis':
      return 'Safe test: crashinvis';

    case 'delaycrash':
      return 'Safe test: delaycrash';

    case 'megaCrashFusion':
      return 'Safe test: megaCrashFusion';

    default:
      return 'Test message dari WhatsApp Backend.';
  }
}


/* =========================================================
   SEND MESSAGE
   ========================================================= */

app.post(
  '/api/whatsapp/send',
  ownerOnly,
  async (req, res) => {
    try {
      if (
        !runtime.socket ||
        runtime.state !==
          'connected'
      ) {
        return res.status(503).json({
          error:
            'WhatsApp belum terhubung.'
        });
      }

      const jidRaw =
        req.body?.jid ||
        req.body?.number;

      if (
        !jidRaw
      ) {
        return res.status(400).json({
          error:
            'Nomor tujuan wajib diisi.'
        });
      }

      let jid =
        String(
          jidRaw
        ).trim();

      /*
       * Jika hanya nomor diberikan,
       * ubah menjadi JID WhatsApp.
       */

      if (
        !jid.includes('@')
      ) {
        const number =
          normalizePhoneNumber(
            jid
          );

        if (
          !isValidPhoneNumber(
            number
          )
        ) {
          return res.status(400).json({
            error:
              'Nomor tujuan tidak valid.'
          });
        }

        jid =
          `${number}@s.whatsapp.net`;
      }

      const type =
        String(
          req.body?.type ||
          'normal'
        );

      if (
        !SAFE_TEST_TYPES.has(
          type
        )
      ) {
        return res.status(400).json({
          error:
            'Tipe pesan tidak diizinkan untuk pengujian.'
        });
      }

      /*
       * Mendukung input payload hanya
       * sebagai DATA yang diubah menjadi
       * teks aman.
       */

      let message =
        req.body?.message;

      if (
        message === undefined ||
        message === null ||
        String(message).trim() === ''
      ) {
        if (
          req.body?.payload !==
            undefined &&
          req.body?.payload !==
            null
        ) {
          message =
            typeof req.body.payload ===
            'string'
              ? req.body.payload
              : JSON.stringify(
                  req.body.payload
                );
        }
      }

      message =
        buildSafeTestMessage(
          type,
          message
        );

      /*
       * Rate limit sederhana agar endpoint
       * tidak melakukan pengiriman bertubi-tubi.
       */

      const now =
        Date.now();

      if (
        now -
          runtime.lastSendAt <
        1000
      ) {
        return res.status(429).json({
          error:
            'Tunggu sebentar sebelum mengirim pesan berikutnya.'
        });
      }

      runtime.lastSendAt =
        now;

      await runtime.socket.sendMessage(
        jid,
        {
          text:
            message
        }
      );

      return res.json({
        ok: true,

        jid,

        type,

        message,

        safe:
          true
      });

    } catch (error) {
      logger.error(
        {
          err:
            error?.message ||
            error
        },
        'WhatsApp send failed'
      );

      return res.status(500).json({
        error:
          error?.message ||
          'Pengiriman gagal.'
      });
    }
  }
);


/* =========================================================
   DISCONNECT
   ========================================================= */

app.post(
  '/api/whatsapp/disconnect',
  ownerOnly,
  async (req, res) => {
    try {
      runtime.manualDisconnect =
        true;

      runtime.generation += 1;

      if (
        runtime.reconnectTimer
      ) {
        clearTimeout(
          runtime.reconnectTimer
        );

        runtime.reconnectTimer =
          null;
      }

      const socket =
        runtime.socket;

      runtime.socket =
        null;

      runtime.state =
        'disconnected';

      runtime.pairingCode =
        null;

      runtime.pairingInProgress =
        false;

      runtime.message =
        'WhatsApp diputus secara manual.';

      if (
        socket
      ) {
        try {
          await socket.logout();
        } catch {
          /*
           * Socket mungkin sudah tertutup.
           */
        }
      }

      return res.json(
        publicStatus()
      );

    } catch (error) {
      logger.error(
        {
          err:
            error?.message ||
            error
        },
        'WhatsApp disconnect failed'
      );

      return res.status(500).json({
        error:
          error?.message ||
          'Gagal memutuskan WhatsApp.'
      });
    }
  }
);


/* =========================================================
   RESET SESSION
   ========================================================= */

app.post(
  '/api/whatsapp/reset',
  ownerOnly,
  async (req, res) => {
    try {
      runtime.manualDisconnect =
        true;

      runtime.generation += 1;

      if (
        runtime.reconnectTimer
      ) {
        clearTimeout(
          runtime.reconnectTimer
        );

        runtime.reconnectTimer =
          null;
      }

      const socket =
        runtime.socket;

      runtime.socket =
        null;

      if (
        socket
      ) {
        try {
          await socket.logout();
        } catch {
          /*
           * Socket mungkin sudah tertutup.
           */
        }
      }

      runtime.state =
        'idle';

      runtime.pairingCode =
        null;

      runtime.phone =
        null;

      runtime.authState =
        null;

      runtime.saveCreds =
        null;

      runtime.pairingInProgress =
        false;

      runtime.reconnectAttempts =
        0;

      runtime.message =
        'Session direset.';

      /*
       * Hapus credential lokal.
       */

      try {
        await fs.rm(
          SESSION_DIR,
          {
            recursive: true,
            force: true
          }
        );
      } catch (error) {
        logger.warn(
          {
            err:
              error?.message ||
              error
          },
          'Gagal menghapus session directory'
        );
      }

      return res.json({
        ok: true,

        message:
          'Session WhatsApp berhasil direset.',

        ...publicStatus()
      });

    } catch (error) {
      logger.error(
        {
          err:
            error?.message ||
            error
        },
        'WhatsApp session reset failed'
      );

      return res.status(500).json({
        error:
          error?.message ||
          'Gagal mereset session WhatsApp.'
      });
    }
  }
);


/* =========================================================
   404
   ========================================================= */

app.use(
  (req, res) => {
    res.status(404).json({
      error:
        'Endpoint tidak ditemukan.'
    });
  }
);


/* =========================================================
   ERROR HANDLER
   ========================================================= */

app.use(
  (
    error,
    req,
    res,
    next
  ) => {
    logger.error(
      {
        err:
          error?.message ||
          error
      },
      'Express error'
    );

    if (
      res.headersSent
    ) {
      return next(
        error
      );
    }

    return res.status(500).json({
      error:
        error?.message ||
        'Internal server error.'
    });
  }
);


/* =========================================================
   START SERVER
   ========================================================= */

app.listen(
  PORT,
  '0.0.0.0',
  () => {
    console.log(
      `WhatsApp Backend berjalan pada port ${PORT}`
    );

    console.log(
      `Session directory: ${SESSION_DIR}`
    );

    console.log(
      `Owner: ${OWNER_EMAIL}`
    );
  }
);


/* =========================================================
   PROCESS HANDLERS
   ========================================================= */

process.on(
  'unhandledRejection',
  error => {
    logger.error(
      {
        err:
          error?.message ||
          error
      },
      'Unhandled promise rejection'
    );
  }
);

process.on(
  'uncaughtException',
  error => {
    logger.error(
      {
        err:
          error?.message ||
          error
      },
      'Uncaught exception'
    );
  }
);
