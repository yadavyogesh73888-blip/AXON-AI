const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

// Static files केवल MRS dashboard फ़ाइल के लिए (AXON AI के index.html को root static से expose न करें)
const DASHBOARD_FILE = path.join(__dirname, 'mrs-dashboard.html');

// Root route -> MRS Dashboard
app.get('/', (req, res) => {
  res.sendFile(DASHBOARD_FILE, (err) => {
    if (err) {
      res.status(err.statusCode || 500).json({
        error: 'MRS Dashboard file (mrs-dashboard.html) not found on server.'
      });
    }
  });
});

// Optional direct route for mrs-dashboard.html
app.get('/mrs-dashboard.html', (req, res) => {
  res.sendFile(DASHBOARD_FILE, (err) => {
    if (err) {
      res.status(err.statusCode || 500).json({
        error: 'MRS Dashboard file not found on server.'
      });
    }
  });
});

// Health endpoint (संरक्षित)
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'MRS AI (Maharaj Research System)',
    version: '1.0',
    timestamp: new Date().toISOString()
  });
});

// API info endpoint (संरक्षित)
app.get('/api', (req, res) => {
  res.status(200).json({
    service: 'MRS API',
    status: 'online',
    endpoints: [
      'GET /health',
      'GET /api',
      'POST /api/chat',
      'POST /api/v1/chat/completions',
      'POST /api/v1/admin/verify'
    ]
  });
});

// In-memory demo/fallback store (Production में Firebase Firestore Admin SDK से जोड़ें)
const apiKeysStore = new Map();
const moduleState = {
  chat: true,
  image: true,
  video: true,
  music: true
};

function hashKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

function validateApiKeyMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    return res.status(401).json({ error: 'Missing Authorization Bearer API key.' });
  }

  // यदि keys store में हैं तो hash व quota जाँचें
  if (apiKeysStore.size > 0) {
    const digest = hashKey(token);
    const keyRecord = apiKeysStore.get(digest);
    if (!keyRecord) {
      return res.status(401).json({ error: 'Invalid or revoked MRS API key.' });
    }
    if (!keyRecord.active) {
      return res.status(403).json({ error: 'MRS API key is deactivated.' });
    }
    if (keyRecord.dailyUsed >= keyRecord.dailyQuota) {
      return res.status(429).json({ error: 'Daily API quota exceeded.' });
    }
    keyRecord.dailyUsed += 1;
    keyRecord.monthlyUsed += 1;
    req.mrsKeyRecord = keyRecord;
  }

  next();
}

function requireAdminMiddleware(req, res, next) {
  const adminSecret = process.env.MRS_ADMIN_SECRET;
  const providedSecret = req.headers['x-admin-secret'];

  if (!adminSecret) {
    return res.status(503).json({
      error: 'MRS_ADMIN_SECRET is not configured in server environment variables.'
    });
  }

  if (!providedSecret || providedSecret !== adminSecret) {
    return res.status(403).json({ error: 'Unauthorized admin access.' });
  }

  next();
}

// Existing /api/chat endpoint (संरक्षित)
app.post('/api/chat', async (req, res) => {
  try {
    const { message, prompt, mode = 'friendly' } = req.body || {};
    const userText = (message || prompt || '').toString().trim();

    if (!userText) {
      return res.status(400).json({ error: 'Message or prompt is required.' });
    }

    if (!moduleState.chat) {
      return res.status(503).json({ error: 'MRS Chat AI module is currently disabled.' });
    }

    return res.status(200).json({
      service: 'MRS AI',
      endpoint: '/api/chat',
      mode,
      reply: `[MRS ${mode.toUpperCase()}]: Received "${userText}". Connect your upstream LLM provider key in Render ENV for live model responses.`
    });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error in /api/chat.' });
  }
});

// MRS v1 Chat endpoint with API key & quota check
app.post('/api/v1/chat/completions', validateApiKeyMiddleware, (req, res) => {
  if (!moduleState.chat) {
    return res.status(503).json({ error: 'MRS Chat AI module is disabled.' });
  }

  const { mode = 'friendly', messages = [] } = req.body || {};
  const lastMsg = Array.isArray(messages) && messages.length > 0
    ? messages[messages.length - 1]?.content || ''
    : '';

  return res.status(200).json({
    id: `mrs_chat_${Date.now()}`,
    object: 'chat.completion',
    platform: 'MRS AI (Maharaj Research System)',
    mode,
    choices: [
      {
        message: {
          role: 'assistant',
          content: `[MRS ${mode.toUpperCase()}]: Processed "${String(lastMsg).slice(0, 200)}".`
        }
      }
    ],
    quota_remaining: req.mrsKeyRecord
      ? {
          daily: Math.max(0, req.mrsKeyRecord.dailyQuota - req.mrsKeyRecord.dailyUsed),
          monthly: Math.max(0, req.mrsKeyRecord.monthlyQuota - req.mrsKeyRecord.monthlyUsed)
        }
      : null
  });
});

// Server-side Admin verification endpoint (Secret env var से चेक होता है)
app.post('/api/v1/admin/verify', requireAdminMiddleware, (req, res) => {
  res.status(200).json({
    authenticated: true,
    role: 'MASTER_ADMIN',
    modules: moduleState
  });
});

// Server-side API key creation (Raw key केवल response में एक बार लौटती है, store में hash रहता है)
app.post('/api/v1/admin/keys', requireAdminMiddleware, (req, res) => {
  const { name = 'MRS Key', dailyQuota = 500, monthlyQuota = 15000 } = req.body || {};
  const rawKey = `mrs_live_${crypto.randomBytes(24).toString('hex')}`;
  const digest = hashKey(rawKey);

  const record = {
    id: `key_${Date.now()}`,
    name: String(name).slice(0, 80),
    prefix: `${rawKey.slice(0, 14)}...${rawKey.slice(-4)}`,
    active: true,
    dailyQuota: Number(dailyQuota) || 500,
    monthlyQuota: Number(monthlyQuota) || 15000,
    dailyUsed: 0,
    monthlyUsed: 0,
    createdAt: new Date().toISOString()
  };

  apiKeysStore.set(digest, record);

  // Raw key केवल इसी response में एक बार दी जाती है
  res.status(201).json({
    key: rawKey,
    metadata: record,
    warning: 'Store this key securely. It will not be shown again.'
  });
});

app.listen(PORT, () => {
  console.log(`MRS AI Server running on port ${PORT}`);
});
