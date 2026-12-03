import express from "express";
import cors from "cors";
import pino from "pino";
import admin from "firebase-admin";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from "@whiskeysockets/baileys";
import fs from "node:fs";
import path from "node:path";

const app = express();
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const OWNER_EMAIL = (process.env.OWNER_EMAIL || "").toLowerCase();
const AUTH_DIR = process.env.AUTH_DIR || "/var/data/wa-auth";

app.use(cors({
  origin: process.env.FRONTEND_ORIGIN
    ? process.env.FRONTEND_ORIGIN.split(",")
    : false
}));

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("FIREBASE_SERVICE_ACCOUNT belum diatur");
  process.exit(1);
}

const serviceAccount = JSON.parse(
  process.env.FIREBASE_SERVICE_ACCOUNT
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

async function ownerOnly(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ")
      ? header.slice(7)
      : "";

    if (!token) {
      return res.status(401).json({ error: "Token diperlukan" });
    }

    const decoded = await admin.auth().verifyIdToken(token);

    if (
      !OWNER_EMAIL ||
      (decoded.email || "").toLowerCase() !== OWNER_EMAIL
    ) {
      return res.status(403).json({ error: "Akses Owner ditolak" });
    }

    req.owner = decoded;
    next();
  } catch {
    res.status(401).json({ error: "Autentikasi gagal" });
  }
}

let sock = null;
let connected = false;
let connecting = false;
let pairingCode = null;
let phoneNumber = null;

const logger = pino({ level: "silent" });

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "Fzh Project Backend" });
});

app.get("/api/whatsapp/status", ownerOnly, (req, res) => {
  res.json({
    connected,
    connecting,
    phoneNumber: connected ? phoneNumber : null
  });
});

app.post("/api/whatsapp/pair", ownerOnly, async (req, res) => {
  try {
    if (connected) {
      return res.json({ connected: true });
    }

    if (connecting) {
      return res.status(409).json({
        error: "Proses pairing sedang berlangsung"
      });
    }

    const number = String(req.body.number || "")
      .replace(/\D/g, "");

    if (!/^[1-9]\d{7,14}$/.test(number)) {
      return res.status(400).json({
        error: "Nomor harus memakai kode negara"
      });
    }

    fs.mkdirSync(AUTH_DIR, { recursive: true });

    const { state, saveCreds } =
      await useMultiFileAuthState(AUTH_DIR);

    phoneNumber = number;
    connecting = true;

    sock = makeWASocket({
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ["Fzh Project", "Chrome", "1.0.0"]
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        connected = true;
        connecting = false;
        pairingCode = null;
      }

      if (connection === "close") {
        connected = false;
        connecting = false;

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        if (statusCode !== DisconnectReason.loggedOut) {
          sock = null;
        }
      }
    });

    const code = await sock.requestPairingCode(number);
    pairingCode = code;

    res.json({
      ok: true,
      pairingCode: code,
      message: "Masukkan kode di WhatsApp > Perangkat Tertaut"
    });

  } catch (error) {
    connecting = false;
    res.status(500).json({
      error: "Pairing gagal",
      detail: error.message
    });
  }
});

app.post("/api/whatsapp/disconnect", ownerOnly, async (req, res) => {
  try {
    if (sock) {
      await sock.logout();
      sock = null;
    }

    connected = false;
    connecting = false;
    pairingCode = null;
    phoneNumber = null;

    res.json({ ok: true, connected: false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/whatsapp/send", ownerOnly, async (req, res) => {
  try {
    if (!connected || !sock) {
      return res.status(409).json({
        error: "WhatsApp pengirim belum terhubung"
      });
    }

    const target = String(req.body.target || "")
      .replace(/\D/g, "");

    const bugType = String(req.body.bugType || "")
      .trim()
      .slice(0, 80);

    if (!/^[1-9]\d{7,14}$/.test(target)) {
      return res.status(400).json({
        error: "Nomor target tidak valid"
      });
    }

    if (!bugType) {
      return res.status(400).json({
        error: "BUG TYPE belum dipilih"
      });
    }

    const jid = `${target}@s.whatsapp.net`;

    await sock.sendMessage(jid, {
      text: `Fzh Project - Pengujian\nJenis: ${bugType}`
    });

    res.json({
      ok: true,
      sent: true,
      type: bugType
    });

  } catch (error) {
    res.status(500).json({
      error: "Pengiriman gagal",
      detail: error.message
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Fzh Project Backend berjalan di port ${PORT}`);
});
