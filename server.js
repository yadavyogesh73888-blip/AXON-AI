require("dotenv").config();
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const path = require("path");
const crypto = require("crypto");
const admin = require("firebase-admin");

// Safe pdf-parse loader (compatible with both v1 function export and v2 PDFParse class export)
let pdfParseModule = null;
try {
  pdfParseModule = require("pdf-parse");
} catch (err) {
  console.warn("[AXON-AI] Warning: pdf-parse module not loaded:", err.message);
}

// Cloudflare & Env sanitization helpers
function cleanEnvId(val) {
  if (typeof val !== "string") return "";
  return val.trim().replace(/^["']+|["']+$/g, "");
}

function sanitizeModel(val, fallback) {
  if (typeof val !== "string") return fallback;
  const cleaned = val.trim().replace(/^["']+|["']+$/g, "");
  return cleaned || fallback;
}

const GROQ_API_KEY = cleanEnvId(process.env.GROQ_API_KEY);
const GROQ_API_KEY_VIDEO_CALL =
  cleanEnvId(process.env.GROQ_API_KEY_VIDEO_CALL) || GROQ_API_KEY;
const ELEVENLABS_API_KEY = cleanEnvId(process.env.ELEVENLABS_API_KEY);

const CF_IMG_ACC = cleanEnvId(process.env.CLOUDFLARE_ACCOUNT_ID_IMAGE_EDIT_MODEL);
const CF_IMG_TOK = cleanEnvId(process.env.CLOUDFLARE_API_TOKEN_IMAGE_EDIT_MODEL);
const CF_VID_GEN_ACC = cleanEnvId(process.env.CLOUDFLARE_ACCOUNT_ID_VIDEO_GENERATE_MODEL);
const CF_VID_GEN_TOK = cleanEnvId(process.env.CLOUDFLARE_API_TOKEN_VIDEO_GENERATE_MODEL);
const CF_VID_EDIT_ACC = cleanEnvId(process.env.CLOUDFLARE_ACCOUNT_ID_VIDEO_EDIT_MODEL);
const CF_VID_EDIT_TOK = cleanEnvId(process.env.CLOUDFLARE_API_TOKEN_VIDEO_EDIT_MODEL);

if (!GROQ_API_KEY) {
  console.warn("[AXON-AI] Warning: GROQ_API_KEY is missing.");
}
if (!GROQ_API_KEY_VIDEO_CALL) {
  console.warn("[AXON-AI] Warning: GROQ_API_KEY_VIDEO_CALL is missing.");
}
if (!ELEVENLABS_API_KEY) {
  console.warn("[AXON-AI] Warning: ELEVENLABS_API_KEY is missing.");
}

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const MAX_VIDEO_ANALYSIS_FRAMES = 50;
const MAX_MEDIA_JOBS = 1000;

app.set("trust proxy", 1);

// ==================== IN-MEMORY ASYNC JOB TRACKER (0% -> 100% REAL PROGRESS) ====================
const mediaJobs = new Map();

function pruneMediaJobs() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, job] of mediaJobs.entries()) {
    if ((job.updatedAt || job.createdAt) < cutoff) {
      mediaJobs.delete(id);
    }
  }
  while (mediaJobs.size > MAX_MEDIA_JOBS) {
    const oldestKey = mediaJobs.keys().next().value;
    if (!oldestKey) break;
    mediaJobs.delete(oldestKey);
  }
}

function setMediaJobProgress(jobId, patch) {
  pruneMediaJobs();
  const prev = mediaJobs.get(jobId) || {
    jobId,
    status: "processing",
    progress: 0,
    stage: "Initializing...",
    createdAt: Date.now()
  };
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  mediaJobs.set(jobId, next);
  return next;
}

// Cleanup old completed/failed jobs every 15 minutes
const jobCleanupTimer = setInterval(pruneMediaJobs, 15 * 60 * 1000);
if (typeof jobCleanupTimer.unref === "function") {
  jobCleanupTimer.unref();
}

// ==================== FIREBASE ADMIN ====================
if (!admin.apps.length) {
  try {
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
      console.log("[AXON-AI] Firebase Admin initialized.");
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      admin.initializeApp({ credential: admin.credential.applicationDefault() });
      console.log("[AXON-AI] Firebase Admin initialized.");
    } else {
      console.warn(
        "[AXON-AI] Warning: Firebase Admin credentials not set (FIREBASE_SERVICE_ACCOUNT_JSON missing)."
      );
    }
  } catch (err) {
    console.warn("[AXON-AI] Firebase Admin warning:", err.message);
  }
}

// ==================== MODEL & PROVIDER SETTINGS ====================
const CHAT_MODEL = sanitizeModel(process.env.GROQ_MODEL, "openai/gpt-oss-120b");
const VISION_MODEL = sanitizeModel(process.env.GROQ_VISION_MODEL, "qwen/qwen3.8-27b");

// Cloudflare Workers AI Verified Image Models
const CLOUDFLARE_IMAGE_GEN_MODEL = sanitizeModel(
  process.env.CLOUDFLARE_IMAGE_GEN_MODEL,
  "@cf/black-forest-labs/flux-2-klein-9b"
);
const CLOUDFLARE_IMAGE_EDIT_MODEL = sanitizeModel(
  process.env.CLOUDFLARE_IMAGE_EDIT_MODEL,
  "@cf/black-forest-labs/flux-2-klein-9b"
);
const CLOUDFLARE_BG_REMOVE_MODEL = sanitizeModel(
  process.env.CLOUDFLARE_BG_REMOVE_MODEL,
  "@cf/bria/remove-background"
);

const FAL_TEXT_TO_VIDEO_MODEL = sanitizeModel(
  process.env.FAL_TEXT_TO_VIDEO_MODEL,
  "fal-ai/wan/v2.2-a14b/text-to-video"
);
const FAL_IMAGE_TO_VIDEO_MODEL = sanitizeModel(
  process.env.FAL_IMAGE_TO_VIDEO_MODEL,
  "fal-ai/wan/v2.2-a14b/image-to-video"
);
const FAL_VIDEO_EDIT_MODEL = sanitizeModel(
  process.env.FAL_VIDEO_EDIT_MODEL,
  "fal-ai/wan/v2.2-a14b/video-to-video"
);

const REPLICATE_TEXT_TO_VIDEO_MODEL = sanitizeModel(
  process.env.REPLICATE_TEXT_TO_VIDEO_MODEL,
  "wan-video/wan-2.1-t2v-480p"
);
const REPLICATE_IMAGE_TO_VIDEO_MODEL = sanitizeModel(
  process.env.REPLICATE_IMAGE_TO_VIDEO_MODEL,
  "wan-video/wan-2.1-i2v-480p"
);
const REPLICATE_VIDEO_EDIT_MODEL = sanitizeModel(
  process.env.REPLICATE_VIDEO_EDIT_MODEL,
  "wan-video/wan-2.1-v2v-480p"
);

// ==================== RATE LIMITERS ====================
const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 25,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { reply: "Too many requests. Please wait a minute and try again." }
});

const healthLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { status: "failed", message: "Too many health checks. Please try again later." }
});

const visionLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 25,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { ok: false, error: "Too many image requests. Please wait a minute." }
});

const videoGenLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 15,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { ok: false, error: "Too many video generation/editing requests. Please wait a minute." }
});

const ttsLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { ok: false, error: "Too many voice TTS requests. Please wait a minute." }
});

const pdfLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { ok: false, error: "Too many PDF extraction requests. Please wait a minute (max 5/min)." }
});

const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { ok: false, error: "Too many web search requests. Please wait a minute." }
});

const codeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { ok: false, error: "Too many coding assistant requests. Please wait a minute." }
});

const backupLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { ok: false, error: "Too many backup/restore requests. Please wait a minute." }
});

// ==================== SECURITY & CORS MIDDLEWARE ====================
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    crossOriginEmbedderPolicy: false
  })
);

const defaultAllowedOrigins = [
  "https://on-ai-1y10.onrender.com",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://localhost:10000",
  "http://127.0.0.1:10000"
];

const envAllowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, "").toLowerCase())
  .filter(Boolean);

const allowedOriginsSet = new Set([
  ...defaultAllowedOrigins.map((o) => o.toLowerCase()),
  ...envAllowedOrigins
]);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || origin === "null") {
        return callback(null, true);
      }
      const normalizedOrigin = origin.trim().replace(/\/+$/, "").toLowerCase();
      if (allowedOriginsSet.has(normalizedOrigin)) {
        return callback(null, true);
      }
      if (
        /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(normalizedOrigin) ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalizedOrigin)
      ) {
        return callback(null, true);
      }
      console.warn("[AXON-AI] Blocked CORS origin:", origin);
      return callback(new Error("CORS_NOT_ALLOWED"));
    },
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
    maxAge: 86400
  })
);

// Route-specific large-payload bypass before global 2MB JSON parser
const LARGE_BODY_PATHS = new Set([
  "/api/vision",
  "/api/video",
  "/api/photo-edit",
  "/api/photo-studio-edit",
  "/api/image-generate",
  "/api/generate-video",
  "/api/video-generate",
  "/api/edit-video",
  "/api/video-edit",
  "/api/pdf-extract",
  "/api/backup/restore"
]);

function normalizeReqPath(req) {
  const raw = (req.originalUrl || req.url || req.path || "").split("?")[0];
  return raw.replace(/\/+$/, "") || "/";
}

app.use((req, res, next) => {
  if (LARGE_BODY_PATHS.has(normalizeReqPath(req))) {
    return next();
  }
  return express.json({ limit: "2mb" })(req, res, next);
});

// ==================== FLEXIBLE BODY PARSER (JSON + STREAM-BOUNDED MULTIPART/FORM-DATA) ====================
function readBoundedStream(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        const err = new Error("PAYLOAD_TOO_LARGE");
        err.statusCode = 413;
        req.destroy(err);
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => fail(err));
    req.on("aborted", () => fail(new Error("REQUEST_ABORTED")));
  });
}

function createFlexibleMediaParser(jsonLimit = "25mb", maxMultipartBytes = 35 * 1024 * 1024) {
  const jsonMiddleware = express.json({ limit: jsonLimit });
  const urlencodedMiddleware = express.urlencoded({ extended: true, limit: jsonLimit });

  return async (req, res, next) => {
    const contentType = (req.headers["content-type"] || "").toLowerCase();
    if (contentType.includes("multipart/form-data")) {
      try {
        const contentLength = Number(req.headers["content-length"] || 0);
        if (contentLength > maxMultipartBytes) {
          return res.status(413).json({
            ok: false,
            error: `Uploaded file exceeds maximum allowed size (${Math.round(
              maxMultipartBytes / (1024 * 1024)
            )} MB).`
          });
        }
        const rawBuf = await readBoundedStream(req, maxMultipartBytes);
        const webRequest = new Request(`http://localhost${req.originalUrl || "/"}`, {
          method: req.method,
          headers: req.headers,
          body: rawBuf
        });
        const formData = await webRequest.formData();
        const parsedBody = {};
        const parsedFiles = {};
        let cumulativeFileBytes = 0;

        for (const [key, value] of formData.entries()) {
          if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
            const arrayBuf = await value.arrayBuffer();
            const buf = Buffer.from(arrayBuf);
            cumulativeFileBytes += buf.length;
            if (cumulativeFileBytes > maxMultipartBytes) {
              return res.status(413).json({
                ok: false,
                error: "Uploaded file is too large."
              });
            }
            const mime = value.type || "application/octet-stream";
            const dataUri = `data:${mime};base64,${buf.toString("base64")}`;
            parsedFiles[key] = {
              fieldName: key,
              fileName: String(value.name || "upload").slice(0, 140),
              mimeType: mime,
              size: buf.length,
              buffer: buf,
              dataUri
            };
            if (!parsedBody[key]) {
              parsedBody[key] = dataUri;
            }
          } else {
            parsedBody[key] = String(value);
          }
        }

        req.body = parsedBody;
        req.uploadedFiles = parsedFiles;
        return next();
      } catch (err) {
        if (err?.message === "PAYLOAD_TOO_LARGE" || err?.statusCode === 413) {
          return res.status(413).json({
            ok: false,
            error: `Uploaded file exceeds maximum allowed size (${Math.round(
              maxMultipartBytes / (1024 * 1024)
            )} MB).`
          });
        }
        console.error("[AXON-AI] MULTIPART PARSE ERROR:", err?.message || err);
        return res.status(400).json({ ok: false, error: "Invalid multipart form upload." });
      }
    }

    if (contentType.includes("application/x-www-form-urlencoded")) {
      return urlencodedMiddleware(req, res, next);
    }

    return jsonMiddleware(req, res, next);
  };
}

// ==================== SHARED HTTP & MEDIA VALIDATION HELPERS ====================
async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeBase64Strict(rawBase64) {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (!cleaned ||
