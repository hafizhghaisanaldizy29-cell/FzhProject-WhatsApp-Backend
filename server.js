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

  /*
   * Indonesia:
   * 08123456789
   * menjadi
   * 628123456789
   */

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

  if (
    socket.authState?.creds
      ?.registered
  ) {
    throw new Error(
      'Sesi WhatsApp ini sudah terdaftar.'
    );
  }

  if (
    runtime.pairingInProgress
  ) {
    throw new Error(
      'Permintaan pairing sedang berjalan. Tunggu kode sebelumnya.'
    );
  }

  const now = Date.now();

  /*
   * Hindari request pairing bertubi-tubi.
   */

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
      'Requesting WhatsApp pairing code'
    );

    /*
     * requestPairingCode hanya dipanggil
     * setelah connection.update memberi
     * tanda bahwa socket sudah siap.
     */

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
      'WhatsApp pairing code generated'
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
      60000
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

  /*
   * Simpan credential setiap kali
   * Baileys memperbaruinya.
   */

  sock.ev.on(
    'creds.update',
    saveCreds
  );

  /*
   * CONNECTION UPDATE
   */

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

      /* ---------------------------------------------
         SOCKET CONNECTING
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
         * Jangan langsung request berkali-kali.
         * Jika belum registered, satu request saja.
         */

        if (
          !sock.authState.creds
            .registered &&
          !runtime.pairingCode &&
          !runtime.pairingInProgress
        ) {
          try {
            await requestPairingCode(
              sock,
              phoneNumber,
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
                  'kesalahan tidak diketahui'
                }`;

              logger.warn(
                {
                  err: error
                },
                'Pairing code request during connecting failed'
              );
            }
          }
        }
      }

      /* ---------------------------------------------
         QR EVENT
         --------------------------------------------- */

      /*
       * Baileys juga dapat mengirim QR
       * ketika pairing-code flow aktif.
       *
       * QR digunakan sebagai fallback trigger
       * apabila event connecting belum menghasilkan
       * kode.
       */

      if (
        qr &&
        !sock.authState.creds
          .registered &&
        !runtime.pairingCode &&
        !runtime.pairingInProgress
      ) {
        try {
          await requestPairingCode(
            sock,
            phoneNumber,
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
                'kesalahan tidak diketahui'
              }`;

            logger.warn(
              {
                err: error
              },
              'Pairing code request from QR event failed'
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
              String(
                phoneNumber || ''
              ).slice(-4)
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
           OTHER DISCONNECTS
           ----------------------------------------- */

        if (
          runtime.reconnectAttempts <
          6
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
            `Koneksi WhatsApp ditutup (kode ${statusCode}). ${detail}`;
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
  if (
    runtime.starting
  ) {
    throw new Error(
      'Permintaan koneksi sedang diproses. Tunggu sebentar.'
    );
  }

  /*
   * Kalau sudah connected,
   * tidak perlu membuat socket baru.
   */

  if (
    runtime.socket &&
    runtime.state ===
      'connected'
  ) {
    return publicStatus();
  }

  /*
   * Kalau socket sedang pairing dengan
   * nomor yang sama, kembalikan status.
   */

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

  runtime.state =
    'connecting';

  runtime.message =
    'Menyiapkan pairing WhatsApp…';

  runtime.pairingCode =
    null;

  runtime.phone =
    phoneNumber;

  runtime.pairingInProgress =
    false;

  runtime.reconnectAttempts =
    0;

  if (
    runtime.reconnectTimer
  ) {
    clearTimeout(
      runtime.reconnectTimer
    );

    runtime.reconnectTimer =
      null;
  }

  try {
    await fs.mkdir(
      SESSION_DIR,
      {
        recursive:
          true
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
     * Kalau session sebelumnya sudah
     * terdaftar, cukup reconnect saja.
     */

    if (
      state.creds.registered
    ) {
      await openSocket(
        phoneNumber,
        state,
        saveCreds
      );

      return await waitForResult(
        30000
      );
    }

    await openSocket(
      phoneNumber,
      state,
      saveCreds
    );

    /*
     * Tunggu sampai:
     *
     * 1. pairingCode tersedia
     * 2. connected
     * 3. disconnected
     */

    return await waitForResult(
      45000
    );

  } catch (error) {
    runtime.socket =
      null;

    runtime.state =
      'disconnected';

    runtime.pairingCode =
      null;

    runtime.pairingInProgress =
      false;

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
   WAIT FOR PAIRING RESULT
   ========================================================= */

function waitForResult(
  timeoutMs
) {
  return new Promise(
    (
      resolve,
      reject
    ) => {
      const startedAt =
        Date.now();

      const timer =
        setInterval(
          () => {
            /*
             * Kode sudah tersedia.
             */

            if (
              runtime.pairingCode
            ) {
              clearInterval(
                timer
              );

              resolve(
                publicStatus()
              );

              return;
            }

            /*
             * Sudah connected.
             */

            if (
              runtime.state ===
              'connected'
            ) {
              clearInterval(
                timer
              );

              resolve(
                publicStatus()
              );

              return;
            }

            /*
             * Gagal.
             */

            if (
              runtime.state ===
              'disconnected'
            ) {
              clearInterval(
                timer
              );

              reject(
                new Error(
                  runtime.message
                )
              );

              return;
            }

            /*
             * Timeout.
             */

            if (
              Date.now() -
                startedAt >
              timeoutMs
            ) {
              clearInterval(
                timer
              );

              reject(
                new Error(
                  `WhatsApp belum memberikan kode pairing dalam ${Math.round(
                    timeoutMs / 1000
                  )} detik. Periksa Railway Logs.`
                )
              );
            }
          },
          250
        );
    }
  );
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
        '1.4.0',

      baileys:
        '6.7.18',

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
        '1.4.0',

      baileys:
        '6.7.18',

      state:
        runtime.state,

      waWebVersion:
        runtime.waWebVersion
    })
);


/* =========================================================
   STATUS
   ========================================================= */

app.get(
  '/api/whatsapp/status',
  ownerOnly,
  (_req, res) =>
    res.json(
      publicStatus()
    )
);


/* =========================================================
   PAIRING ENDPOINT
   ========================================================= */

const pairHandler =
  async (
    req,
    res
  ) => {
    const phoneNumber =
      normalizePhoneNumber(
        req.body?.phoneNumber ||
        req.body?.number ||
        ''
      );

    if (
      !isValidPhoneNumber(
        phoneNumber
      )
    ) {
      return res.status(400).json({
        error:
          'Nomor harus 10–15 digit dan menggunakan kode negara. Contoh Indonesia: 6281234567890.'
      });
    }

    try {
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
          err: error
        },
        'Pairing request failed'
      );

      return res.status(502).json({
        ok: false,

        error:
          error?.message ||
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
   PAIRING STATUS
   ========================================================= */

app.get(
  '/api/whatsapp/pair/status',
  ownerOnly,
  (_req, res) => {
    return res.json(
      publicStatus()
    );
  }
);


/* =========================================================
   SAFE TEST TYPES
   ========================================================= */

const SAFE_TEST_TYPES = {
  crashinvis: {
    label:
      'CRASH INVIS',
    id:
      'crashinvis'
  },

  delaycrash: {
    label:
      'DELAY CRASH',
    id:
      'delaycrash'
  },

  megaCrashFusion: {
    label:
      'MEGA CRASH FUSION',
    id:
      'megaCrashFusion'
  },

  FrezeNewCrash: {
    label:
      'FREEZE NEW CRASH',
    id:
      'FrezeNewCrash'
  },

  forceClick: {
    label:
      'FORCE CLICK',
    id:
      'forceClick'
  },

  CAllUi: {
    label:
      'CAllUi',
    id:
      'CAllUi'
  },

  CAllUinew: {
    label:
      'CAllUinew',
    id:
      'CAllUinew'
  },

  DELAY: {
    label:
      'DELAY',
    id:
      'DELAY'
  },

  DELAYCOROUSEL: {
    label:
      'DELAYCOROUSEL',
    id:
      'DELAYCOROUSEL'
  },

  DELAYCRASHNEW: {
    label:
      'DELAYCRASHNEW',
    id:
      'DELAYCRASHNEW'
  },

  DELAYDURATION: {
    label:
      'DELAYDURATION',
    id:
      'DELAYDURATION'
  },

  DOCUSQL: {
    label:
      'DOCUSQL',
    id:
      'DOCUSQL'
  },

  FORCECLICK: {
    label:
      'FORCECLICK',
    id:
      'FORCECLICK'
  },

  FORCEEXPIRE: {
    label:
      'FORCEEXPIRE',
    id:
      'FORCEEXPIRE'
  },

  FORCENEW: {
    label:
      'FORCENEW',
    id:
      'FORCENEW'
  },

  UiNEW: {
    label:
      'UiNEW',
    id:
      'UiNEW'
  }
};


/* =========================================================
   SEND SAFE TEST
   ========================================================= */

const sendTypeHandler =
  async (
    req,
    res
  ) => {
    const targetNumber =
      normalizePhoneNumber(
        req.body?.targetNumber ||
        req.body?.target ||
        req.body?.number ||
        ''
      );

    const bugType =
      String(
        req.body?.bugType ||
        req.body?.type ||
        ''
      ).trim();

    const selected =
      SAFE_TEST_TYPES[
        bugType
      ];

    if (
      !isValidPhoneNumber(
        targetNumber
      )
    ) {
      return res.status(400).json({
        error:
          'TARGET NUMBER harus 10–15 digit dan memakai kode negara.'
      });
    }

    if (
      !selected
    ) {
      return res.status(400).json({
        error:
          'BUG TYPE tidak dikenal.'
      });
    }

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
          new Date()
            .toISOString()
      };

      const message =
        [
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
            text:
              message
          }
        );

      return res.json({
        ok:
          true,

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
          err:
            error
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
  async (
    _req,
    res
  ) => {
    runtime.manualDisconnect =
      true;

    runtime.generation +=
      1;

    if (
      runtime.reconnectTimer
    ) {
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

    runtime.pairingInProgress =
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
          await socket.end(
            undefined
          );
        } catch {}
      }
    }

    try {
      await fs.rm(
        SESSION_DIR,
        {
          recursive:
            true,

          force:
            true
        }
      );

      runtime.message =
        'Sesi WhatsApp diputus dan data autentikasi backend dihapus.';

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
  (
    req,
    res
  ) => {
    return res.status(404).json({
      error:
        `Endpoint tidak ditemukan: ${req.method} ${req.path}.`
    });
  }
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
        err:
          error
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
   START SERVER
   ========================================================= */

app.listen(
  PORT,
  '0.0.0.0',
  () => {
    console.log(
      `Fzh Project WhatsApp API v1.4.0 listening on ${PORT}`
    );

    console.log(
      `Session directory: ${SESSION_DIR}`
    );

    console.log(
      'Baileys: 6.7.18'
    );
  }
);
