/**
 * ============================================================================
 * PROJECT: AXON-AI — Production Backend Server (A to Z)
 * AUTHOR: AXON-AI Engineering
 * RUNTIME: Node.js (v18+ / v24+ Compatible) & Express.js
 * ============================================================================
 */

'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const admin = require('firebase-admin');
const path = require('path');
const fs = require('fs');

// ============================================================================
// 1. INITIALIZATION & ENVIRONMENT CONFIGURATION
// ============================================================================

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 10000;
const HOST = '0.0.0.0';
const NODE_ENV = process.env.NODE_ENV || 'production';

// Trust proxy for Render load balancers (required for accurate rate limiting)
app.set('trust proxy', 1);

// AI Models & API Keys Configuration (Never logged or exposed to client)
const CONFIG = {
  GROQ_API_KEY: process.env.GROQ_API_KEY || '',
  GROQ_API_KEY_VIDEO_CALL: process.env.GROQ_API_KEY_VIDEO_CALL || process.env.GROQ_API_KEY || '',
  GROQ_MODEL: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  GROQ_VISION_MODEL: process.env.GROQ_VISION_MODEL || process.env.GROQ_VIDEO_MODEL || 'llama-3.2-90b-vision-preview',
  GROQ_VIDEO_MODEL: process.env.GROQ_VIDEO_MODEL || process.env.GROQ_VISION_MODEL || 'llama-3.2-90b-vision-preview',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  GEMINI_IMAGE_MODEL: process.env.GEMINI_IMAGE_MODEL || 'imagen-3.0-generate-002',
  GEMINI_EDIT_MODEL: process.env.GEMINI_EDIT_MODEL || 'gemini-2.5-flash-image',
  STABILITY_API_KEY: process.env.STABILITY_API_KEY || '',
  AI_HORDE_API_KEY: process.env.AI_HORDE_API_KEY || '0000000000',
  SEARXNG_URL: process.env.SEARXNG_URL || '',
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || '',
  REPLICATE_API_TOKEN: process.env.REPLICATE_API_TOKEN || '',
  FAL_KEY: process.env.FAL_KEY || '',
  ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY || '',
  CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID || '',
  CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN || '',
  REQUEST_TIMEOUT_MS: 45000,
  MAX_PDF_SIZE_BYTES: 15 * 1024 * 1024,   // 15 MB
  MAX_IMAGE_SIZE_BYTES: 10 * 1024 * 1024  // 10 MB
};

// ============================================================================
// 2. FIREBASE ADMIN SDK INITIALIZATION (SECURE)
// ============================================================================

let firebaseInitialized = false;

function initFirebaseAdmin() {
  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawServiceAccount) {
    console.warn('[AXON-AI][WARN] FIREBASE_SERVICE_ACCOUNT not set. Running in unauthenticated fallback mode.');
    return;
  }

  try {
    let parsedAccount;
    const trimmed = rawServiceAccount.trim();
    if (trimmed.startsWith('{')) {
      parsedAccount = JSON.parse(trimmed);
    } else {
      // Support Base64-encoded service account JSON
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      parsedAccount = JSON.parse(decoded);
    }

    if (parsedAccount.private_key) {
      parsedAccount.private_key = parsedAccount.private_key.replace(/\\n/g, '\n');
    }

    admin.initializeApp({
      credential: admin.credential.cert(parsedAccount)
    });

    firebaseInitialized = true;
    console.log('[AXON-AI][AUTH] Firebase Admin SDK initialized successfully.');
  } catch (err) {
    console.error('[AXON-AI][ERROR] Failed to initialize Firebase Admin SDK:', err.message);
  }
}

initFirebaseAdmin();

// ============================================================================
// 3. SECURITY MIDDLEWARE (HELMET, CORS, BODY PARSERS, RATE LIMITING)
// ============================================================================

app.use(
  helmet({
    contentSecurityPolicy: false, // Allows inline scripts/styles in existing index.html
    crossOriginEmbedderPolicy: false
  })
);

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim())
  : true; // Reflects request origin safely for mobile & Render webviews

app.use(
  cors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: true,
    maxAge: 86400
  })
);

// Parse JSON and URL-encoded payloads with strict size limits
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Global API Rate Limiter (120 requests per 15 minutes per IP)
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Too many requests from this IP. Please slow down and try again shortly.'
  }
});

// Strict Rate Limiter for Heavy Media & PDF Endpoints (25 requests per 15 minutes)
const heavyEndpointLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Media/PDF processing rate limit exceeded. Please wait a few minutes.'
  }
});

app.use('/api', globalLimiter);

// Serve static frontend files (preserves existing index.html without modification)
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

// ============================================================================
// 4. MULTER FILE UPLOAD CONFIGURATION (IN-MEMORY FOR SPEED & ZERO DISK LEAK)
// ============================================================================

const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CONFIG.MAX_PDF_SIZE_BYTES },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf')) {
      cb(null, true);
    } else {
      cb(new Error('INVALID_FILE_TYPE: Only PDF (.pdf) files are allowed.'));
    }
  }
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CONFIG.MAX_IMAGE_SIZE_BYTES },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('INVALID_FILE_TYPE: Only JPG, PNG, WEBP, or GIF images are allowed.'));
    }
  }
});

// ============================================================================
// 5. AUTHENTICATION & UTILITY HELPERS
// ============================================================================

/**
 * Verifies Firebase Bearer token if Firebase Admin is configured.
 * Supports strict enforcement when REQUIRE_AUTH=true, or attaches verified user
 * while keeping compatibility if frontend sends guest requests.
 */
async function verifyFirebaseToken(req, res, next) {
  const requireAuth = process.env.REQUIRE_AUTH === 'true';
  const authHeader = req.headers.authorization || '';

  if (!firebaseInitialized) {
    req.user = { uid: 'local-guest', authenticated: false };
    return next();
  }

  if (!authHeader.startsWith('Bearer ')) {
    if (requireAuth) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Missing or malformed Authorization Bearer token.'
      });
    }
    req.user = { uid: 'guest', authenticated: false };
    return next();
  }

  const idToken = authHeader.split('Bearer ')[1].trim();
  if (!idToken) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Empty authentication token.'
    });
  }

  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken);
    req.user = {
      uid: decodedToken.uid,
      email: decodedToken.email || null,
      name: decodedToken.name || null,
      authenticated: true
    };
    return next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Invalid or expired Firebase authentication token.'
    });
  }
}

/**
 * Fetch wrapper with AbortController timeout management
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = CONFIG.REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });
    return response;
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutError = new Error(`Upstream AI service timed out after ${timeoutMs / 1000}s`);
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight Language Detector for Hindi, Hinglish, and English
 */
function detectUserLanguage(text = '') {
  if (!text || typeof text !== 'string') return 'English';
  // Check Devanagari script range
  if (/[\u0900-\u097F]/.test(text)) {
    return 'Hindi';
  }
  // Check common Hinglish tokens
  const hinglishPattern = /\b(kya|hai|hain|kaise|karo|batao|mujhe|mera|meri|nahi|haan|acha|theek|bhai|yaar|aur|lekin|kyunki|samjhao|likho|bana|do)\b/i;
  if (hinglishPattern.test(text)) {
    return 'Hinglish';
  }
  return 'English';
}

/**
 * Normalizes incoming base64 image strings (strips or preserves data URI safely)
 */
function parseBase64Image(imageInput) {
  if (!imageInput || typeof imageInput !== 'string') return null;
  const match = imageInput.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (match) {
    return {
      mimeType: match[1],
      base64Data: match[2],
      dataUrl: imageInput
    };
  }
  return {
    mimeType: 'image/jpeg',
    base64Data: imageInput,
    dataUrl: `data:image/jpeg;base64,${imageInput}`
  };
}

/**
 * Optional Live Web Search via SearXNG if configured and requested
 */
async function performLiveWebSearch(query) {
  if (!CONFIG.SEARXNG_URL || !query) return null;
  try {
    const searchUrl = `${CONFIG.SEARXNG_URL.replace(/\/$/, '')}/search?q=${encodeURIComponent(query)}&format=json&engines=google,duckduckgo`;
    const resp = await fetchWithTimeout(searchUrl, { method: 'GET' }, 8000);
    if (!resp.ok) return null;
    const data = await resp.json();
    const results = (data.results || []).slice(0, 5).map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.content
    }));
    return results.length > 0 ? results : null;
  } catch {
    return null;
  }
}
