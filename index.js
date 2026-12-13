/**
 * AdPulse AI - Part 1: Core Middleware, DB, Auto-Refresh Tokens, Shopify OAuth & Billing
 */

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const crypto = require('crypto');
require('dotenv').config();

const app = express();

// ============================================================================
// MIDDLEWARE ORDER: CORS BEFORE BODY PARSERS & ROUTES (RAW BODY FOR HMAC)
// ============================================================================
app.use(
  cors({
    origin: true,
    credentials: true,
  })
);

app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(
  express.urlencoded({
    extended: true,
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// ============================================================================
// STARTUP SECURITY & OPTIONAL ENV WARNINGS (MONGODB_URI NOT REQUIRED)
// ============================================================================
if (!process.env.JWT_SECRET) {
  console.warn('[WARN] JWT_SECRET missing, using fallback');
}
const JWT_SECRET = process.env.JWT_SECRET || 'adpulse-dev-secret-123';

const OPTIONAL_ENV_VARS = [
  'SHOPIFY_API_KEY',
  'SHOPIFY_API_SECRET',
  'MONGODB_URI',
  'TIKTOK_CLIENT_KEY',
  'TIKTOK_CLIENT_SECRET',
  'TIKTOK_ACCESS_TOKEN',
  'TIKTOK_REFRESH_TOKEN',
  'TIKTOK_ADVERTISER_ID',
  'META_APP_ID',
  'META_APP_SECRET',
  'META_ACCESS_TOKEN',
  'META_AD_ACCOUNT_ID',
  'META_AD_LIBRARY_TOKEN',
  'GEMINI_API_KEY',
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_VOICE_ID',
  'CRON_SECRET',
];

for (const envKey of OPTIONAL_ENV_VARS) {
  if (!process.env[envKey]) {
    console.warn(`[ENV INFO] Optional variable not set: ${envKey}`);
  }
}

const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-01';
const META_GRAPH_VERSION = 'v21.0';
const TIKTOK_REFRESH_URL = 'https://business-api.tiktok.com/open_api/oauth2/refresh_token/';

const TOP_20_MARKETS = [
  'US', 'GB', 'FR', 'DE', 'AE', 'SA', 'CA', 'AU', 'NL', 'SE',
  'CH', 'ES', 'IT', 'BE', 'NO', 'DK', 'SG', 'QA', 'KW', 'NZ',
];

const SUPPORTED_LANGUAGES = ['English', 'Urdu', 'Arabic', 'Hindi', 'Pashto', 'Punjabi'];

const PLANS = {
  TRIAL: {
    name: '3-Day Trial',
    priceMonthly: 0,
    trialDays: 3,
    limits: { scripts: 10, voices: 5, winningProductsDaily: 10, autoKill: true },
  },
  STARTER: {
    name: 'STARTER Plan',
    priceMonthly: 19,
    trialDays: 3,
    limits: { scripts: 20, voices: 10, winningProductsDaily: 10, autoKill: true },
  },
  PRO: {
    name: 'PRO Plan',
    priceMonthly: 39,
    trialDays: 3,
    limits: { scripts: 50, voices: 20, winningProductsDaily: 50, autoKill: true },
  },
  ULTRA: {
    name: 'ULTRA Plan',
    priceMonthly: 99,
    trialDays: 3,
    limits: { scripts: Infinity, voices: 100, winningProductsDaily: 200, autoKill: true },
  },
};

// ============================================================================
// MONGODB CONNECTION, SCHEMAS & IN-MEMORY FALLBACK
// ============================================================================
let mongoConnectionPromise = null;
const memoryStore = {
  user: {
    _id: 'local-dev-user',
    shopDomain: process.env.DEFAULT_SHOP_DOMAIN || 'demo-store.myshopify.com',
    email: 'owner@adpulse.ai',
    platform: 'shopify',
    plan: 'TRIAL',
    autoKillThreshold: Number(process.env.AUTO_KILL_THRESHOLD || 25),
    shopifyTokenInvalid: false,
    tiktokAccessToken: process.env.TIKTOK_ACCESS_TOKEN || '',
    tiktokRefreshToken: process.env.TIKTOK_REFRESH_TOKEN || '',
    tiktokAdvertiserId: process.env.TIKTOK_ADVERTISER_ID || '',
    tiktokTokenExpiresAt: process.env.TIKTOK_TOKEN_EXPIRES_AT
      ? new Date(Number(process.env.TIKTOK_TOKEN_EXPIRES_AT))
      : null,
    metaAccessToken: process.env.META_ACCESS_TOKEN || '',
    metaAdAccountId: process.env.META_AD_ACCOUNT_ID || '',
    metaTokenExpiresAt: null,
    lastTokenRefreshAt: null,
    tokenRefreshLogs: [],
    trialEndsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    usage: {
      scriptsUsed: 0,
      voicesUsed: 0,
      winningProductsToday: 0,
      lastWinningProductsDate: new Date().toISOString().slice(0, 10),
    },
  },
};

function isMongoConfigured() {
  return Boolean(process.env.MONGODB_URI && String(process.env.MONGODB_URI).trim());
}

async function ensureMongoConnected() {
  if (!isMongoConfigured()) return null;
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  if (!mongoConnectionPromise) {
    mongoConnectionPromise = mongoose
      .connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 4000 })
      .then((conn) => {
        console.log('[MongoDB] Connected successfully');
        return conn;
      })
      .catch((err) => {
        mongoConnectionPromise = null;
        console.warn('[MongoDB] Fallback to in-memory mode:', err.message);
        return null;
      });
  }
  return mongoConnectionPromise;
}

ensureMongoConnected();

const userSchema = new mongoose.Schema(
  {
    shopDomain: { type: String, index: true },
    email: { type: String, index: true },
    platform: { type: String, default: 'shopify' },
    shopifyAccessToken: String,
    shopifyTokenInvalid: { type: Boolean, default: false },
    shopifySubscriptionId: String,
    tiktokAccessToken: String,
    tiktokRefreshToken: String,
    tiktokAdvertiserId: String,
    tiktokTokenExpiresAt: Date,
    metaAccessToken: String,
    metaAdAccountId: String,
    metaTokenExpiresAt: Date,
    lastTokenRefreshAt: Date,
    tokenRefreshLogs: [
      {
        tokenType: String,
        refreshedAt: Date,
        success: Boolean,
      },
    ],
    autoKillThreshold: { type: Number, default: 25 },
    plan: {
      type: String,
      enum: ['TRIAL', 'STARTER', 'PRO', 'ULTRA'],
      default: 'TRIAL',
    },
    trialEndsAt: {
      type: Date,
      default: () => new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
    },
    usage: {
      scriptsUsed: { type: Number, default: 0 },
      voicesUsed: { type: Number, default: 0 },
      winningProductsToday: { type: Number, default: 0 },
      lastWinningProductsDate: {
        type: String,
        default: () => new Date().toISOString().slice(0, 10),
      },
    },
  },
  { timestamps: true }
);

const User = mongoose.models.User || mongoose.model('User', userSchema);

async function resolveActiveUser(userPayload = {}) {
  const conn = await ensureMongoConnected();
  if (conn && mongoose.connection.readyState === 1) {
    try {
      if (userPayload.userId && userPayload.userId !== 'local-dev-user') {
        const byId = await User.findById(userPayload.userId).catch(() => null);
        if (byId) return byId;
      }
      if (userPayload.shopDomain) {
        const byShop = await User.findOne({ shopDomain: userPayload.shopDomain }).catch(() => null);
        if (byShop) return byShop;
      }
      const anyUser = await User.findOne({}).catch(() => null);
      if (anyUser) return anyUser;
    } catch (_err) {
      // Fallback
    }
  }
  return memoryStore.user;
}

async function saveUserState(userDoc, patch = {}) {
  Object.assign(memoryStore.user, patch);
  if (userDoc && userDoc !== memoryStore.user) {
    Object.assign(userDoc, patch);
  }
  const conn = await ensureMongoConnected();
  if (
    conn &&
    mongoose.connection.readyState === 1 &&
    userDoc &&
    userDoc._id &&
    userDoc._id !== 'local-dev-user' &&
    typeof userDoc.save === 'function'
  ) {
    await userDoc.save().catch(() => {});
  }
}

app.use('/api', async (_req, _res, next) => {
  await ensureMongoConnected();
  return next();
});

async function appendTokenRefreshLog(userDoc, tokenType, success) {
  const now = new Date();
  const entry = { tokenType, refreshedAt: now, success: Boolean(success) };
  memoryStore.user.lastTokenRefreshAt = now;
  memoryStore.user.tokenRefreshLogs = [...(memoryStore.user.tokenRefreshLogs || []), entry].slice(-50);

  if (userDoc && userDoc !== memoryStore.user) {
    userDoc.lastTokenRefreshAt = now;
    if (!Array.isArray(userDoc.tokenRefreshLogs)) userDoc.tokenRefreshLogs = [];
    userDoc.tokenRefreshLogs.push(entry);
  }

  const conn = await ensureMongoConnected();
  if (conn && mongoose.connection.readyState === 1 && userDoc && userDoc._id && userDoc._id !== 'local-dev-user') {
    await User.findByIdAndUpdate(
      userDoc._id,
      {
        $set: { lastTokenRefreshAt: now },
        $push: { tokenRefreshLogs: { $each: [entry], $slice: -50 } },
      },
      { new: true }
    ).catch(() => {});
  }
}

async function checkAndIncrementQuota(userDoc, type) {
  const activeUser = userDoc || memoryStore.user;
  const planKey = activeUser?.plan && PLANS[activeUser.plan] ? activeUser.plan : 'TRIAL';
  const planLimits = PLANS[planKey].limits;
  const today = new Date().toISOString().slice(0, 10);

  const currentUsage = {
    scriptsUsed: activeUser?.usage?.scriptsUsed || 0,
    voicesUsed: activeUser?.usage?.voicesUsed || 0,
    winningProductsToday:
      activeUser?.usage?.lastWinningProductsDate === today
        ? activeUser?.usage?.winningProductsToday || 0
        : 0,
    lastWinningProductsDate: today,
  };

  let limit;
  let used;
  if (type === 'script') {
    limit = planLimits.scripts;
    used = currentUsage.scriptsUsed;
  } else if (type === 'voice') {
    limit = planLimits.voices;
    used = currentUsage.voicesUsed;
  } else if (type === 'winning_products') {
    limit = planLimits.winningProductsDaily;
    used = currentUsage.winningProductsToday;
  } else {
    throw new Error(`Unknown quota type: ${type}`);
  }

  if (used >= limit) {
    return {
      allowed: false,
      reason: `Plan limit reached for ${type} (${used}/${limit} on ${planKey})`,
      limit,
      used,
      plan: planKey,
    };
  }

  if (type === 'script') currentUsage.scriptsUsed = used + 1;
  else if (type === 'voice') currentUsage.voicesUsed = used + 1;
  else if (type === 'winning_products') currentUsage.winningProductsToday = used + 1;

  activeUser.usage = currentUsage;
  memoryStore.user.usage = { ...currentUsage };

  const conn = await ensureMongoConnected();
  if (
    conn &&
    mongoose.connection.readyState === 1 &&
    activeUser._id &&
    activeUser._id !== 'local-dev-user' &&
    typeof activeUser.save === 'function'
  ) {
    await activeUser.save().catch(() => {});
  }

  return {
    allowed: true,
    used:
      type === 'script'
        ? currentUsage.scriptsUsed
        : type === 'voice'
        ? currentUsage.voicesUsed
        : currentUsage.winningProductsToday,
    limit,
    plan: planKey,
  };
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized: Bearer token required' });
  try {
    req.userPayload = jwt.verify(token, JWT_SECRET);
    return next();
  } catch (_err) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
}

app.use('/api', (req, res, next) => {
  const publicApiPaths = [
    '/health',
    '/auth/session',
    '/shopify/auth',
    '/shopify/callback',
    '/cron/refresh-tokens',
    '/webhooks/customers/data_request',
    '/webhooks/customers/redact',
    '/webhooks/shop/redact',
    '/webhooks/app-subscriptions-update',
  ];
  if (publicApiPaths.includes(req.path)) return next();
  return requireAuth(req, res, next);
});

function verifyShopifyHmac(req) {
  const secret = process.env.SHOPIFY_API_SECRET;
  const hmacHeader = req.get('X-Shopify-Hmac-Sha256') || req.query.hmac;
  if (!secret || !hmacHeader) return false;

  let digest;
  if (
    req.rawBody &&
    Buffer.isBuffer(req.rawBody) &&
    req.rawBody.length > 0 &&
    req.get('X-Shopify-Hmac-Sha256')
  ) {
    digest = crypto.createHmac('sha256', secret).update(req.rawBody).digest('base64');
  } else {
    const queryCopy = { ...req.query };
    delete queryCopy.hmac;
    delete queryCopy.signature;
    const message = Object.keys(queryCopy)
      .sort()
      .map((k) => `${k}=${Array.isArray(queryCopy[k]) ? queryCopy[k].join(',') : queryCopy[k]}`)
      .join('&');
    digest = crypto.createHmac('sha256', secret).update(message).digest('hex');
  }

  const a = Buffer.from(digest, 'utf8');
  const b = Buffer.from(String(hmacHeader), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function callShopifyApiSafe({ requestFn, userDoc = null }) {
  try {
    const data = await requestFn();
    if (userDoc && userDoc.shopifyTokenInvalid) {
      await saveUserState(userDoc, { shopifyTokenInvalid: false });
    }
    return { ok: true, data };
  } catch (err) {
    const status = err?.response?.status;
    if (status === 401) {
      console.error('[Shopify 401 Error]: Shopify token invalid, please reconnect store');
      if (userDoc) await saveUserState(userDoc, { shopifyTokenInvalid: true });
      return {
        ok: false,
        status: 401,
        error: 'Shopify token invalid, please reconnect store',
        needsReconnect: true,
      };
    }
    throw err;
  }
}

async function createShopifyAppSubscription({ shopDomain, accessToken, planKey, returnUrl }) {
  const plan = PLANS[planKey];
  if (!plan || !plan.priceMonthly) {
    throw new Error('Only paid plans (STARTER / PRO / ULTRA) support appSubscriptionCreate');
  }

  const mutation = `
    mutation AppSubscriptionCreate($name: String!, $returnUrl: URL!, $trialDays: Int, $lineItems: [AppSubscriptionLineItemInput!]!) {
      appSubscriptionCreate(
        name: $name
        returnUrl: $returnUrl
        trialDays: $trialDays
        lineItems: $lineItems
      ) {
        appSubscription { id status }
        confirmationUrl
        userErrors { field message }
      }
    }
  `;

  const variables = {
    name: `AdPulse AI ${plan.name}`,
    returnUrl,
    trialDays: plan.trialDays || 3,
    lineItems: [
      {
        plan: {
          appRecurringPricingDetails: {
            price: { amount: plan.priceMonthly, currencyCode: 'USD' },
            interval: 'EVERY_30_DAYS',
          },
        },
      },
    ],
  };

  const response = await axios.post(
    `https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    { query: mutation, variables },
    {
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      },
    }
  );

  const result = response.data?.data?.appSubscriptionCreate;
  if (result?.userErrors?.length) {
    throw new Error(result.userErrors.map((e) => e.message).join('; '));
  }
  return result;
}

function resolveSubscriptionPlanFromWebhook(subPayload = {}) {
  const name = String(subPayload.name || '').toUpperCase();
  const amount = Number(
    subPayload.price ||
      subPayload.line_items?.[0]?.plan?.app_recurring_pricing_details?.price?.amount ||
      0
  );
  if (name.includes('ULTRA') || amount >= 99) return 'ULTRA';
  if (name.includes('PRO') || amount >= 39) return 'PRO';
  return 'STARTER';
}

// ============================================================================
// AUTO-REFRESHING TOKENS: TIKTOK & META
// ============================================================================
let activeTikTokRefreshPromise = null;

function isTikTokTokenExpiredOrUnauthorized(err) {
  const status = err?.response?.status;
  const apiCode = Number(err?.response?.data?.code);
  const msg = String(err?.response?.data?.message || err?.message || '').toLowerCase();
  return (
    status === 401 ||
    apiCode === 40100 ||
    apiCode === 40101 ||
    apiCode === 40102 ||
    msg.includes('access token') ||
    msg.includes('expired') ||
    msg.includes('invalid')
  );
}

async function persistTikTokTokensToMongo({
  userDoc,
  shopDomain,
  accessToken,
  refreshToken,
  expiresAt,
  refreshedAt,
}) {
  const updateFields = {
    tiktokAccessToken: accessToken,
    ...(refreshToken ? { tiktokRefreshToken: refreshToken } : {}),
    ...(expiresAt ? { tiktokTokenExpiresAt: expiresAt } : {}),
    ...(refreshedAt ? { lastTokenRefreshAt: refreshedAt } : {}),
  };

  await saveUserState(userDoc, updateFields);

  const conn = await ensureMongoConnected();
  if (!conn || mongoose.connection.readyState !== 1) return;
  const logEntry = { tokenType: 'tiktok', refreshedAt: refreshedAt || new Date(), success: true };

  if (userDoc && userDoc._id && userDoc._id !== 'local-dev-user') {
    await User.findByIdAndUpdate(
      userDoc._id,
      { $set: updateFields, $push: { tokenRefreshLogs: { $each: [logEntry], $slice: -50 } } },
      { new: true }
    ).catch(() => {});
    return;
  }

  if (shopDomain) {
    const existingByShop = await User.findOne({ shopDomain }).catch(() => null);
    if (existingByShop) {
      await User.findByIdAndUpdate(
        existingByShop._id,
        { $set: updateFields, $push: { tokenRefreshLogs: { $each: [logEntry], $slice: -50 } } },
        { new: true }
      ).catch(() => {});
    }
  }
}

async function refreshTikTokToken(options = {}) {
  const { overrideRefreshToken = null, userDoc = null, shopDomain = null } = options;
  if (activeTikTokRefreshPromise) return activeTikTokRefreshPromise;

  activeTikTokRefreshPromise = (async () => {
    const clientKey = process.env.TIKTOK_CLIENT_KEY;
    const clientSecret = process.env.TIKTOK_CLIENT_SECRET;
    const refreshToken =
      overrideRefreshToken || userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN;

    if (!clientKey || !clientSecret || !refreshToken) {
      await appendTokenRefreshLog(userDoc, 'tiktok', false);
      throw new Error('Missing TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, or TIKTOK_REFRESH_TOKEN');
    }

    try {
      const params = new URLSearchParams({
        grant_type: 'refresh_token',
        client_key: clientKey,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      });

      const response = await axios.post(TIKTOK_REFRESH_URL, params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });

      const payload = response.data?.data || response.data || {};
      const newAccessToken = payload.access_token;
      const newRefreshToken = payload.refresh_token || refreshToken;
      const expiresInSec = Number(payload.expires_in || 86400);
      const nowMs = Date.now();
      const expiresAtDate = new Date(nowMs + expiresInSec * 1000);
      const refreshedAtDate = new Date(nowMs);

      if (!newAccessToken) throw new Error('TikTok refresh response did not contain access_token');

      process.env.TIKTOK_ACCESS_TOKEN = newAccessToken;
      process.env.TIKTOK_TOKEN_EXPIRES_AT = String(expiresAtDate.getTime());
      if (newRefreshToken) process.env.TIKTOK_REFRESH_TOKEN = newRefreshToken;

      await persistTikTokTokensToMongo({
        userDoc,
        shopDomain,
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        expiresAt: expiresAtDate,
        refreshedAt: refreshedAtDate,
      });

      return newAccessToken;
    } catch (err) {
      await appendTokenRefreshLog(userDoc, 'tiktok', false);
      throw err;
    }
  })();

  try {
    return await activeTikTokRefreshPromise;
  } finally {
    activeTikTokRefreshPromise = null;
  }
}

async function getValidTikTokToken(options = {}) {
  const { userDoc = null, shopDomain = null, fallbackToken = null } = options;
  const currentToken =
    userDoc?.tiktokAccessToken || fallbackToken || process.env.TIKTOK_ACCESS_TOKEN || '';

  const rawExpiresAt =
    userDoc?.tiktokTokenExpiresAt ||
    (process.env.TIKTOK_TOKEN_EXPIRES_AT ? Number(process.env.TIKTOK_TOKEN_EXPIRES_AT) : null);

  if (rawExpiresAt) {
    const expiresAtMs = new Date(rawExpiresAt).getTime();
    if (!Number.isNaN(expiresAtMs) && expiresAtMs - Date.now() < 30 * 60 * 1000) {
      try {
        return await refreshTikTokToken({ userDoc, shopDomain });
      } catch (_err) {
        return currentToken;
      }
    }
  }
  return currentToken;
}

async function callTikTokWithAutoRefresh({
  initialToken,
  refreshToken,
  userDoc = null,
  shopDomain = null,
  requestFn,
}) {
  const tokenToUse = await getValidTikTokToken({
    userDoc,
    shopDomain,
    fallbackToken: initialToken || process.env.TIKTOK_ACCESS_TOKEN,
  });

  try {
    return await requestFn(tokenToUse);
  } catch (err) {
    if (!isTikTokTokenExpiredOrUnauthorized(err)) throw err;
    const refreshedToken = await refreshTikTokToken({
      overrideRefreshToken:
        refreshToken || userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN,
      userDoc,
      shopDomain,
    });
    return await requestFn(refreshedToken);
  }
}

let activeMetaRefreshPromise = null;

async function refreshMetaToken(options = {}) {
  const { userDoc = null, currentToken = null } = options;
  if (activeMetaRefreshPromise) return activeMetaRefreshPromise;

  activeMetaRefreshPromise = (async () => {
    const oldToken =
      currentToken || userDoc?.metaAccessToken || process.env.META_ACCESS_TOKEN || '';
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret || !oldToken) return oldToken;

    try {
      const response = await axios.get(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`,
        {
          params: {
            grant_type: 'fb_exchange_token',
            client_id: appId,
            client_secret: appSecret,
            fb_exchange_token: oldToken,
          },
        }
      );

      const newAccessToken = response.data?.access_token;
      if (!newAccessToken) {
        await appendTokenRefreshLog(userDoc, 'meta', false);
        return oldToken;
      }

      const expiresInSec = Number(response.data?.expires_in || 60 * 24 * 60 * 60);
      const nowMs = Date.now();
      const expiresAtDate = new Date(nowMs + expiresInSec * 1000);
      const refreshedAtDate = new Date(nowMs);

      process.env.META_ACCESS_TOKEN = newAccessToken;
      await saveUserState(userDoc, {
        metaAccessToken: newAccessToken,
        metaTokenExpiresAt: expiresAtDate,
        lastTokenRefreshAt: refreshedAtDate,
      });

      const conn = await ensureMongoConnected();
      if (conn && mongoose.connection.readyState === 1 && userDoc && userDoc._id && userDoc._id !== 'local-dev-user') {
        await User.findByIdAndUpdate(
          userDoc._id,
          {
            $set: {
              metaAccessToken: newAccessToken,
              metaTokenExpiresAt: expiresAtDate,
              lastTokenRefreshAt: refreshedAtDate,
            },
            $push: {
              tokenRefreshLogs: {
                $each: [{ tokenType: 'meta', refreshedAt: refreshedAtDate, success: true }],
                $slice: -50,
              },
            },
          },
          { new: true }
        ).catch(() => {});
      }

      return newAccessToken;
    } catch (err) {
      console.error('[Meta Token Refresh Error]:', err.response?.data || err.message);
      await appendTokenRefreshLog(userDoc, 'meta', false);
      return oldToken;
    }
  })();

  try {
    return await activeMetaRefreshPromise;
  } finally {
    activeMetaRefreshPromise = null;
  }
}

async function getValidMetaToken(options = {}) {
  const { userDoc = null, fallbackToken = null } = options;
  const oldToken =
    userDoc?.metaAccessToken || fallbackToken || process.env.META_ACCESS_TOKEN || '';

  const expiresAtVal = userDoc?.metaTokenExpiresAt;
  if (expiresAtVal) {
    const expiresAtMs = new Date(expiresAtVal).getTime();
    if (!Number.isNaN(expiresAtMs) && expiresAtMs - Date.now() < 7 * 24 * 60 * 60 * 1000) {
      return await refreshMetaToken({ userDoc, currentToken: oldToken });
    }
  }
  return oldToken;
}

function getMetaAdLibraryToken(userDoc, resolvedMetaToken = '') {
  return (
    process.env.META_AD_LIBRARY_TOKEN ||
    resolvedMetaToken ||
    userDoc?.metaAccessToken ||
    process.env.META_ACCESS_TOKEN ||
    ''
  );
}
// ============================================================================
// AdPulse AI - Part 2: Spy/Fallback Engines, AI Script+MP3, Ad Guard & UI
// ============================================================================

async function fetchTikTokAds(accessToken, advertiserId, userDoc = null, shopDomain = null) {
  const advId = advertiserId || userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const startingToken = await getValidTikTokToken({
    userDoc,
    shopDomain,
    fallbackToken: accessToken || process.env.TIKTOK_ACCESS_TOKEN,
  });
  if (!startingToken || !advId) return [];

  try {
    const data = await callTikTokWithAutoRefresh({
      initialToken: startingToken,
      refreshToken: userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN,
      userDoc,
      shopDomain,
      requestFn: async (token) => {
        const response = await axios.get('https://business-api.tiktok.com/open_api/v1.3/ad/get/', {
          headers: { 'Access-Token': token },
          params: { advertiser_id: advId, page_size: 100 },
        });
        return response.data;
      },
    });
    return data?.data?.list || [];
  } catch (err) {
    console.error('[TikTok /ad/get/ Error]:', err.response?.data || err.message);
    return [];
  }
}

async function fetchTikTokSpyAds({ query = 'winning product', country = 'US', userDoc = null, shopDomain = null }) {
  const advId = userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const startingToken = await getValidTikTokToken({
    userDoc,
    shopDomain,
    fallbackToken: userDoc?.tiktokAccessToken || process.env.TIKTOK_ACCESS_TOKEN,
  });

  if (!startingToken || !advId) {
    return {
      ads: [],
      errorBanner: 'TikTok Access Token or Advertiser ID missing',
      fixSuggestion:
        'Set TIKTOK_ACCESS_TOKEN, TIKTOK_REFRESH_TOKEN, and TIKTOK_ADVERTISER_ID (and Commercial Content API access for broad public spy).',
    };
  }

  try {
    const data = await callTikTokWithAutoRefresh({
      initialToken: startingToken,
      refreshToken: userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN,
      userDoc,
      shopDomain,
      requestFn: async (token) => {
        const response = await axios.get('https://business-api.tiktok.com/open_api/v1.3/ad/get/', {
          headers: { 'Access-Token': token },
          params: { advertiser_id: advId, page_size: 50 },
        });
        return response.data;
      },
    });

    const list = data?.data?.list || [];
    const qLower = String(query || '').toLowerCase();
    const filtered = qLower
      ? list.filter((a) => String(a.ad_name || '').toLowerCase().includes(qLower))
      : list;
    const sourceList = filtered.length ? filtered : list;

    const mapped = sourceList.map((ad, idx) => ({
      id: `tt-spy-${ad.ad_id || idx}-${country}`,
      source: 'TikTok Ads Spy',
      country,
      advertiserName: ad.advertiser_name || `TikTok Advertiser ${advId}`,
      headline: ad.ad_name || `TikTok Ad #${idx + 1}`,
      body: `Status: ${ad.opt_status || ad.operation_status || 'ACTIVE'}`,
      adLink: ad.landing_page_url || 'https://ads.tiktok.com',
      winningScore: Math.min(98, 72 + ((idx * 5) % 25)),
    }));

    return {
      ads: mapped,
      errorBanner: '',
      fixSuggestion:
        'Note: Broad public TikTok Creative Center / Ad Library spy requires TikTok Commercial Content API approval.',
    };
  } catch (err) {
    const msg = String(err.response?.data?.message || err.message || 'TikTok Ads Spy request failed');
    return {
      ads: [],
      errorBanner: msg,
      fixSuggestion:
        'Verify TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, TIKTOK_REFRESH_TOKEN for auto-refresh, and Commercial Content API permissions.',
    };
  }
}

async function fetchTikTokAdSpendAndConversions(
  accessToken,
  advertiserId,
  adIds = [],
  userDoc = null,
  shopDomain = null
) {
  const advId = advertiserId || userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const startingToken = await getValidTikTokToken({
    userDoc,
    shopDomain,
    fallbackToken: accessToken || process.env.TIKTOK_ACCESS_TOKEN,
  });
  if (!startingToken || !advId) return [];

  const today = new Date().toISOString().slice(0, 10);
  const filteringArray =
    adIds.length > 0
      ? [{ field_name: 'ad_ids', filter_type: 'IN', filter_value: JSON.stringify(adIds.map(String)) }]
      : [{ field_name: 'ad_status', filter_type: 'IN', filter_value: JSON.stringify(['AD_STATUS_DELIVERY_OK']) }];

  try {
    const data = await callTikTokWithAutoRefresh({
      initialToken: startingToken,
      refreshToken: userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN,
      userDoc,
      shopDomain,
      requestFn: async (token) => {
        const response = await axios.get(
          'https://business-api.tiktok.com/open_api/v1.3/report/integrated/get/',
          {
            headers: { 'Access-Token': token },
            params: {
              advertiser_id: advId,
              report_type: 'BASIC',
              data_level: 'AUCTION_AD',
              dimensions: JSON.stringify(['ad_id']),
              metrics: JSON.stringify(['spend', 'conversion', 'impressions', 'clicks']),
              start_date: today,
              end_date: today,
              filtering: JSON.stringify(filteringArray),
            },
          }
        );
        return response.data;
      },
    });
    return data?.data?.list || [];
  } catch (err) {
    console.error('[TikTok Report Error]:', err.response?.data || err.message);
    return [];
  }
}

async function pauseTikTokAd(accessToken, advertiserId, adId, userDoc = null, shopDomain = null) {
  const advId = advertiserId || userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const startingToken = await getValidTikTokToken({
    userDoc,
    shopDomain,
    fallbackToken: accessToken || process.env.TIKTOK_ACCESS_TOKEN,
  });

  return await callTikTokWithAutoRefresh({
    initialToken: startingToken,
    refreshToken: userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN,
    userDoc,
    shopDomain,
    requestFn: async (token) => {
      const response = await axios.post(
        'https://business-api.tiktok.com/open_api/v1.3/ad/status/update/',
        { advertiser_id: advId, ad_ids: [String(adId)], opt_status: 'DISABLE' },
        { headers: { 'Access-Token': token, 'Content-Type': 'application/json' } }
      );
      return response.data;
    },
  });
}

async function fetchMetaAdLibraryAds({ query = 'winning product', country = 'US', userDoc = null }) {
  const resolvedMeta = await getValidMetaToken({ userDoc });
  const token = getMetaAdLibraryToken(userDoc, resolvedMeta);
  if (!token) {
    return {
      ads: [],
      errorBanner: 'Meta Ad Library Token Missing',
      fixSuggestion:
        'Set META_AD_LIBRARY_TOKEN or META_ACCESS_TOKEN in environment variables and ensure Meta Ad Library / Commercial Content API access is enabled for your app.',
    };
  }

  try {
    const response = await axios.get(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/ads_archive`,
      {
        params: {
          access_token: token,
          ad_reached_countries: JSON.stringify([country]),
          search_terms: query,
          ad_active_status: 'ACTIVE',
          fields: [
            'id',
            'page_name',
            'ad_creative_bodies',
            'ad_creative_link_titles',
            'ad_snapshot_url',
            'impressions',
            'spend',
          ].join(','),
          limit: 25,
        },
      }
    );

    const rows = response.data?.data || [];
    const mapped = rows.map((item, idx) => {
      const impLower = Number(item.impressions?.lower_bound || 1000 * (idx + 1));
      const score = Math.min(99, Math.max(55, Math.round(60 + Math.log10(impLower + 10) * 8)));
      return {
        id: item.id,
        source: 'Meta Ad Library',
        country,
        advertiserName: item.page_name || 'Meta Advertiser',
        headline:
          item.ad_creative_link_titles?.[0] ||
          item.ad_creative_bodies?.[0]?.slice(0, 80) ||
          query,
        body: item.ad_creative_bodies?.[0] || '',
        adLink: item.ad_snapshot_url || `https://www.facebook.com/ads/library/?id=${item.id}`,
        winningScore: score,
      };
    });

    return { ads: mapped, errorBanner: '', fixSuggestion: '' };
  } catch (err) {
    const rawMsg = String(
      err.response?.data?.error?.message ||
        err.response?.data?.message ||
        err.message ||
        'Meta Ad Library request failed'
    );
    return {
      ads: [],
      errorBanner: rawMsg,
      fixSuggestion:
        'Generate a fresh user/system token with ads_read / Ad Library permissions, verify Meta Commercial Content API approval on your Meta Developer App, and update META_AD_LIBRARY_TOKEN / META_ACCESS_TOKEN.',
    };
  }
}

async function fetchTikTokMetaFallbackProducts({ query = 'gadget', country = 'US' }) {
  const cleanQ = String(query || 'gadget').trim();
  const items = [];

  try {
    const res = await axios.get('https://dummyjson.com/products/search', {
      params: { q: cleanQ, limit: 8 },
      timeout: 6000,
    });
    const list = res.data?.products || [];
    list.forEach((p, i) => {
      const uniquePhoto =
        (Array.isArray(p.images) && p.images[0]) ||
        p.thumbnail ||
        `https://cdn.dummyjson.com/product-images/${(i % 20) + 1}/thumbnail.jpg`;
      const basePrice = Number(p.price || 29 + i * 7);
      const sellPrice = Number((basePrice * 1.45).toFixed(2));
      const score = Math.min(98, Math.max(60, Math.round(68 + (Number(p.rating || 4.2) - 3) * 14 + i * 2)));
      items.push({
        id: `fb-${p.id || i}-${country}`,
        source: 'TikTok+Meta Fallback Feed',
        country,
        advertiserName: p.brand || 'Direct Commerce Seller',
        headline: p.title || `${cleanQ} Item ${i + 1}`,
        price: `$${sellPrice}`,
        body: p.description || `Trending ${cleanQ} product in ${country}.`,
        adLink: `https://www.tiktok.com/search?q=${encodeURIComponent(p.title || cleanQ)}`,
        photo: uniquePhoto,
        winningScore: score,
      });
    });
  } catch (_err) {
    // Continue
  }

  return items;
}

async function fetchMetaCampaignSpendAndSales(accessToken, adAccountId, userDoc = null) {
  const token = await getValidMetaToken({
    userDoc,
    fallbackToken: accessToken || process.env.META_ACCESS_TOKEN,
  });
  const rawAccount = adAccountId || userDoc?.metaAdAccountId || process.env.META_AD_ACCOUNT_ID;
  if (!token || !rawAccount) return [];

  const formattedAccount = rawAccount.startsWith('act_') ? rawAccount : `act_${rawAccount}`;
  try {
    const response = await axios.get(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${formattedAccount}/ads`,
      {
        params: {
          access_token: token,
          fields: 'id,name,status,insights.date_preset(today){spend,actions}',
          limit: 50,
        },
      }
    );

    return (response.data?.data || []).map((ad) => {
      const insight = ad.insights?.data?.[0] || {};
      const spend = Number(insight.spend || 0);
      const actions = insight.actions || [];
      const purchaseAction = actions.find((a) =>
        ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'].includes(a.action_type)
      );
      const sales = Number(purchaseAction?.value || 0);
      return {
        platform: 'meta',
        adId: ad.id,
        name: ad.name,
        status: ad.status,
        spend,
        sales,
      };
    });
  } catch (err) {
    console.error('[Meta Ads Insights Error]:', err.response?.data || err.message);
    return [];
  }
}

async function pauseMetaAd(accessToken, adId, userDoc = null) {
  const token = await getValidMetaToken({
    userDoc,
    fallbackToken: accessToken || process.env.META_ACCESS_TOKEN,
  });
  const response = await axios.post(
    `https://graph.facebook.com/${META_GRAPH_VERSION}/${adId}`,
    null,
    { params: { access_token: token, status: 'PAUSED' } }
  );
  return response.data;
}

async function callGeminiText(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is missing');
  const response = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
    { contents: [{ parts: [{ text: prompt }] }] }
  );
  return response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
}

async function generateLocalSlangScript({
  product,
  country = 'US',
  language = 'English',
  slang = 'local street slang',
}) {
  const lang = SUPPORTED_LANGUAGES.includes(language) ? language : 'English';
  const prompt = `Write a 20-second viral video ad script using ${slang} for the product "${product}" tailored to ${country}.
CRITICAL LANGUAGE RULE: Write the ENTIRE script strictly in ${lang}. Do NOT force Urdu or switch languages unless ${lang} is selected.
Keep it punchy, spoken-word ready, around 45-65 words.`;

  const text = await callGeminiText(prompt);
  if (!text) throw new Error('Empty response from Gemini');
  return text;
}

async function generateElevenLabsVoiceBase64(text, voiceId) {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  const targetVoice = voiceId || process.env.ELEVENLABS_VOICE_ID;
  if (!apiKey || !targetVoice) throw new Error('ElevenLabs Key Missing');

  const response = await axios.post(
    `https://api.elevenlabs.io/v1/text-to-speech/${targetVoice}`,
    { text, model_id: 'eleven_multilingual_v2' },
    {
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      responseType: 'arraybuffer',
    }
  );

  return Buffer.from(response.data).toString('base64');
}

// ============================================================================
// ROUTES: HEALTH, SESSION AUTH, CRON, SHOPIFY OAUTH, TOKENS, BILLING & WEBHOOKS
// ============================================================================
app.get('/api/health', async (_req, res) => {
  await ensureMongoConnected();
  res.json({
    status: 'ok',
    service: 'AdPulse AI Backend',
    runtime: 'vercel-serverless',
    dbMode: mongoose.connection.readyState === 1 ? 'mongodb' : 'memory-fallback',
    shopifyApiVersion: SHOPIFY_API_VERSION,
    metaGraphVersion: META_GRAPH_VERSION,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/cron/refresh-tokens', async (req, res) => {
  const cronSecret = req.get('x-cron-secret') || req.headers['x-cron-secret'];
  if (!process.env.CRON_SECRET || cronSecret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid x-cron-secret' });
  }

  try {
    const conn = await ensureMongoConnected();
    const users =
      conn && mongoose.connection.readyState === 1 ? await User.find({}).limit(50) : [memoryStore.user];
    for (const u of users) {
      await refreshTikTokToken({ userDoc: u }).catch(() => {});
      await refreshMetaToken({ userDoc: u }).catch(() => {});
    }
    return res.json({ ok: true, checked: users.length, time: new Date() });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/auth/session', async (req, res) => {
  const { shopDomain, email } = req.body || {};
  let user = memoryStore.user;

  const conn = await ensureMongoConnected();
  if (conn && mongoose.connection.readyState === 1) {
    try {
      const query = shopDomain ? { shopDomain } : email ? { email } : {};
      let dbUser = Object.keys(query).length ? await User.findOne(query) : await User.findOne({});
      if (!dbUser) {
        dbUser = await User.create({
          shopDomain: shopDomain || process.env.DEFAULT_SHOP_DOMAIN || 'demo-store.myshopify.com',
          email: email || 'owner@adpulse.ai',
          tiktokAccessToken: process.env.TIKTOK_ACCESS_TOKEN,
          tiktokRefreshToken: process.env.TIKTOK_REFRESH_TOKEN,
          tiktokAdvertiserId: process.env.TIKTOK_ADVERTISER_ID,
          metaAccessToken: process.env.META_ACCESS_TOKEN,
          metaAdAccountId: process.env.META_AD_ACCOUNT_ID,
        });
      }
      if (dbUser) user = dbUser;
    } catch (_err) {
      user = memoryStore.user;
    }
  }

  const payload = {
    userId: user?._id?.toString() || 'local-dev-user',
    shopDomain: user?.shopDomain || shopDomain || 'demo-store.myshopify.com',
    plan: user?.plan || 'TRIAL',
  };
  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });

  res.json({
    token,
    user: {
      ...payload,
      trialEndsAt: user?.trialEndsAt || new Date(Date.now() + 3 * 86400000),
      plans: PLANS,
    },
  });
});

app.get('/api/tokens/status', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const nowMs = Date.now();

  const ttExpiresAt =
    userDoc?.tiktokTokenExpiresAt ||
    (process.env.TIKTOK_TOKEN_EXPIRES_AT
      ? new Date(Number(process.env.TIKTOK_TOKEN_EXPIRES_AT))
      : null);
  const ttExpiresMs = ttExpiresAt ? new Date(ttExpiresAt).getTime() : null;
  const ttDaysLeft =
    ttExpiresMs && !Number.isNaN(ttExpiresMs)
      ? Number(((ttExpiresMs - nowMs) / (1000 * 60 * 60 * 24)).toFixed(2))
      : null;

  const metaExpiresAt = userDoc?.metaTokenExpiresAt || null;
  const metaExpiresMs = metaExpiresAt ? new Date(metaExpiresAt).getTime() : null;
  const metaDaysLeft =
    metaExpiresMs && !Number.isNaN(metaExpiresMs)
      ? Number(((metaExpiresMs - nowMs) / (1000 * 60 * 60 * 24)).toFixed(2))
      : null;

  const hasShopifyToken = Boolean(userDoc?.shopifyAccessToken || process.env.SHOPIFY_ACCESS_TOKEN);
  const needsReconnect = Boolean(userDoc?.shopifyTokenInvalid);

  return res.json({
    tiktok: {
      configured: Boolean(userDoc?.tiktokAccessToken || process.env.TIKTOK_ACCESS_TOKEN),
      expiresAt: ttExpiresAt ? new Date(ttExpiresAt).toISOString() : null,
      daysLeft: ttDaysLeft,
      autoRefresh: true,
    },
    meta: {
      configured: Boolean(userDoc?.metaAccessToken || process.env.META_ACCESS_TOKEN),
      expiresAt: metaExpiresAt ? new Date(metaExpiresAt).toISOString() : null,
      daysLeft: metaDaysLeft,
      autoRefresh: true,
    },
    shopify: {
      expiresAt: null,
      daysLeft: null,
      neverExpires: true,
      connected: hasShopifyToken,
      needsReconnect,
      autoHeal: true,
    },
    lastTokenRefreshAt: userDoc?.lastTokenRefreshAt || null,
    recentLogs: (userDoc?.tokenRefreshLogs || []).slice(-10),
  });
});

app.post('/api/tokens/refresh-now', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const results = { tiktok: 'skipped', meta: 'skipped' };

  try {
    await refreshTikTokToken({ userDoc, shopDomain: req.userPayload.shopDomain });
    results.tiktok = 'refreshed';
  } catch (err) {
    results.tiktok = `error: ${err.message}`;
  }

  try {
    await refreshMetaToken({ userDoc });
    results.meta = 'checked';
  } catch (err) {
    results.meta = `error: ${err.message}`;
  }

  return res.json({ ok: true, results, lastTokenRefreshAt: userDoc?.lastTokenRefreshAt || new Date() });
});

app.get('/api/shopify/auth', (req, res) => {
  const { shop } = req.query;
  if (!shop || !process.env.SHOPIFY_API_KEY) {
    return res.status(400).json({ error: 'shop query param and SHOPIFY_API_KEY are required' });
  }
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri =
    process.env.SHOPIFY_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/shopify/callback`;
  const scopes = process.env.SHOPIFY_SCOPES || 'read_products,write_products';

  const authUrl = `https://${shop}/admin/oauth/authorize?client_id=${process.env.SHOPIFY_API_KEY}&scope=${encodeURIComponent(
    scopes
  )}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;

  return res.json({ authUrl, state });
});

app.get('/api/shopify/callback', async (req, res) => {
  const { shop, code } = req.query;
  if (!shop || !code) return res.status(400).send('Missing shop or code in Shopify callback');
  if (req.query.hmac && !verifyShopifyHmac(req)) {
    return res.status(401).send('Invalid Shopify HMAC signature');
  }

  try {
    const tokenRes = await axios.post(`https://${shop}/admin/oauth/access_token`, {
      client_id: process.env.SHOPIFY_API_KEY,
      client_secret: process.env.SHOPIFY_API_SECRET,
      code,
    });

    const accessToken = tokenRes.data?.access_token;
    if (accessToken) {
      await saveUserState(memoryStore.user, {
        shopDomain: shop,
        shopifyAccessToken: accessToken,
        shopifyTokenInvalid: false,
      });

      const conn = await ensureMongoConnected();
      if (conn && mongoose.connection.readyState === 1) {
        await User.findOneAndUpdate(
          { shopDomain: shop },
          { $set: { shopDomain: shop, shopifyAccessToken: accessToken, shopifyTokenInvalid: false } },
          { upsert: true, new: true }
        ).catch(() => {});
      }
    }

    return res.redirect(`/?shop=${encodeURIComponent(shop)}&shopify=connected`);
  } catch (err) {
    console.error('[Shopify OAuth Callback Error]:', err.response?.data || err.message);
    return res.status(500).send('Shopify OAuth failed');
  }
});

app.post('/api/billing/subscribe', async (req, res) => {
  const { plan, shopDomain: bodyShop } = req.body || {};
  if (!PLANS[plan]) {
    return res.status(400).json({ error: 'Invalid plan. Choose TRIAL, STARTER, PRO, or ULTRA.' });
  }

  const userDoc = await resolveActiveUser(req.userPayload);
  const targetShop = bodyShop || userDoc?.shopDomain || req.userPayload.shopDomain;
  const shopToken = userDoc?.shopifyAccessToken || process.env.SHOPIFY_ACCESS_TOKEN;

  if ((plan === 'STARTER' || plan === 'PRO' || plan === 'ULTRA') && targetShop && shopToken) {
    try {
      const shopCall = await callShopifyApiSafe({
        userDoc,
        requestFn: () =>
          createShopifyAppSubscription({
            shopDomain: targetShop,
            accessToken: shopToken,
            planKey: plan,
            returnUrl:
              process.env.SHOPIFY_BILLING_RETURN_URL ||
              `${req.protocol}://${req.get('host')}/?shop=${encodeURIComponent(targetShop)}&billing=${plan}`,
          }),
      });

      if (!shopCall.ok) {
        return res.status(shopCall.status || 401).json({
          error: shopCall.error,
          needsReconnect: shopCall.needsReconnect,
        });
      }

      const subResult = shopCall.data;
      await saveUserState(userDoc, {
        shopifySubscriptionId: subResult?.appSubscription?.id || userDoc?.shopifySubscriptionId,
      });

      return res.json({
        message: `Shopify billing charge created for ${PLANS[plan].name}`,
        plan,
        confirmationUrl: subResult?.confirmationUrl,
        subscription: subResult?.appSubscription,
        details: PLANS[plan],
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to create Shopify subscription' });
    }
  }

  await saveUserState(userDoc, { plan });
  return res.json({
    message: `Plan updated to ${PLANS[plan].name}`,
    plan,
    details: PLANS[plan],
  });
});

app.post('/api/webhooks/app-subscriptions-update', async (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  const shopDomain = req.get('X-Shopify-Shop-Domain') || req.body?.shop_domain;
  const subPayload = req.body?.app_subscription || req.body || {};
  const status = String(subPayload.status || '').toUpperCase();

  let nextPlan = null;
  if (status === 'ACTIVE') nextPlan = resolveSubscriptionPlanFromWebhook(subPayload);
  else if (status === 'CANCELLED') nextPlan = 'TRIAL';

  if (nextPlan) {
    await saveUserState(memoryStore.user, { plan: nextPlan });
    const conn = await ensureMongoConnected();
    if (conn && mongoose.connection.readyState === 1) {
      const query = shopDomain
        ? { shopDomain }
        : subPayload.admin_graphql_api_id
        ? { shopifySubscriptionId: subPayload.admin_graphql_api_id }
        : null;
      if (query) {
        await User.findOneAndUpdate(query, {
          $set: {
            plan: nextPlan,
            ...(subPayload.admin_graphql_api_id ? { shopifySubscriptionId: subPayload.admin_graphql_api_id } : {}),
          },
        }).catch(() => {});
      }
    }
  }

  return res.status(200).json({ ok: true, webhook: 'app_subscriptions/update', status, plan: nextPlan || 'UNCHANGED' });
});

app.post('/api/webhooks/customers/data_request', (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  return res.status(200).json({ ok: true, webhook: 'customers/data_request' });
});

app.post('/api/webhooks/customers/redact', (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  return res.status(200).json({ ok: true, webhook: 'customers/redact' });
});

app.post('/api/webhooks/shop/redact', async (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  const shopDomain = req.body?.shop_domain;
  const conn = await ensureMongoConnected();
  if (conn && mongoose.connection.readyState === 1 && shopDomain) {
    await User.deleteOne({ shopDomain }).catch(() => {});
  }
  return res.status(200).json({ ok: true, webhook: 'shop/redact' });
});

// ============================================================================
// 17 FEATURE ROUTES: WINNING RADAR, META/TIKTOK SPY, SCRIPT+VOICE, AUTO-KILL, AI ADS
// ============================================================================
app.get('/api/winning-products', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const quota = await checkAndIncrementQuota(userDoc, 'winning_products');
  if (!quota.allowed) return res.status(403).json({ error: quota.reason, quota });

  const query = String(req.query.q || 'trending gadget');
  const requestedCountries = req.query.countries
    ? String(req.query.countries)
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean)
    : TOP_20_MARKETS;

  const tiktokRawAds = await fetchTikTokAds(
    userDoc?.tiktokAccessToken,
    userDoc?.tiktokAdvertiserId,
    userDoc,
    req.userPayload.shopDomain
  );

  const sharedTikTokItems = tiktokRawAds.map((ad, idx) => ({
    id: `tt-${ad.ad_id || idx}`,
    source: 'TikTok Ads API',
    advertiserName: ad.advertiser_name || 'Connected TikTok Account',
    headline: ad.ad_name || `TikTok Ad #${idx + 1}`,
    price: ad.price || `$${(24.99 + idx * 5).toFixed(2)}`,
    body: `Status: ${ad.opt_status || ad.operation_status || 'ACTIVE'}`,
    adLink: ad.landing_page_url || 'https://ads.tiktok.com',
    photo: `https://dummyjson.com/products/${(idx % 20) + 1}/thumbnail.jpg`,
    winningScore: Math.min(97, 76 + idx * 3),
  }));

  const perCountryResults = await Promise.all(
    requestedCountries.map(async (country) => {
      const metaRes = await fetchMetaAdLibraryAds({ query, country, userDoc });
      let products = metaRes.ads || [];
      let sourceUsed = 'Meta Ad Library';

      if (!products.length) {
        const fbItems = await fetchTikTokMetaFallbackProducts({ query, country });
        products = [...sharedTikTokItems.map((tt) => ({ ...tt, country })), ...fbItems];
        sourceUsed = 'TikTok+Meta Fallback Feed';
      } else {
        products = [...products, ...sharedTikTokItems.map((tt) => ({ ...tt, country }))];
      }

      return {
        country,
        sourceUsed,
        metaError: metaRes.errorBanner || '',
        count: products.length,
        products,
      };
    })
  );

  return res.json({
    query,
    countriesCount: requestedCountries.length,
    tiktokCallsMade: 1,
    quota,
    markets: perCountryResults,
  });
});

app.get('/api/ad-spy', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const quota = await checkAndIncrementQuota(userDoc, 'winning_products');
  if (!quota.allowed) return res.status(403).json({ error: quota.reason, quota });

  const query = String(req.query.q || 'viral product');
  const country = String(req.query.country || 'US').toUpperCase();

  const [metaResult, tiktokResult] = await Promise.all([
    fetchMetaAdLibraryAds({ query, country, userDoc }),
    fetchTikTokSpyAds({ query, country, userDoc, shopDomain: req.userPayload.shopDomain }),
  ]);

  const combinedAds = [...(metaResult.ads || []), ...(tiktokResult.ads || [])];

  return res.json({
    primarySource: 'Meta Ad Library + TikTok Ads Spy',
    graphVersion: META_GRAPH_VERSION,
    errorBanner: metaResult.errorBanner || '',
    fixSuggestion: metaResult.fixSuggestion || '',
    tiktokErrorBanner: tiktokResult.errorBanner || '',
    tiktokNote: tiktokResult.fixSuggestion || '',
    country,
    query,
    count: combinedAds.length,
    quota,
    ads: combinedAds,
  });
});

app.post('/api/creative/script-and-voice', async (req, res) => {
  const {
    product,
    country = 'US',
    language = 'English',
    slang = 'local street slang',
    voiceId,
  } = req.body || {};

  if (!product) return res.status(400).json({ error: 'product is required' });

  const userDoc = await resolveActiveUser(req.userPayload);
  const scriptQuota = await checkAndIncrementQuota(userDoc, 'script');
  if (!scriptQuota.allowed) return res.status(403).json({ error: scriptQuota.reason, quota: scriptQuota });

  try {
    const script = await generateLocalSlangScript({ product, country, language, slang });

    let voiceQuota = null;
    let audioBase64 = null;
    let voiceError = '';

    if (!process.env.ELEVENLABS_API_KEY || !(voiceId || process.env.ELEVENLABS_VOICE_ID)) {
      voiceError = 'ElevenLabs Key Missing';
    } else {
      voiceQuota = await checkAndIncrementQuota(userDoc, 'voice');
      if (!voiceQuota.allowed) {
        return res.status(403).json({ error: voiceQuota.reason, quota: voiceQuota });
      }
      try {
        audioBase64 = await generateElevenLabsVoiceBase64(script, voiceId);
      } catch (vErr) {
        voiceError = vErr.message || 'ElevenLabs Key Missing';
      }
    }

    return res.json({
      product,
      country,
      language: SUPPORTED_LANGUAGES.includes(language) ? language : 'English',
      slang,
      script,
      voiceError,
      audioMimeType: audioBase64 ? 'audio/mpeg' : null,
      audioBase64,
      quota: { script: scriptQuota, voice: voiceQuota },
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message || 'Failed to generate script',
    });
  }
});

app.post('/api/auto-kill/run', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const rawThreshold =
    req.body?.maxSpendWithoutSales ??
    userDoc?.autoKillThreshold ??
    process.env.AUTO_KILL_THRESHOLD ??
    25;
  const threshold = Number(rawThreshold);
  const dryRun = Boolean(req.body?.dryRun);

  if (typeof req.body?.maxSpendWithoutSales === 'number' && threshold > 0) {
    await saveUserState(userDoc, { autoKillThreshold: threshold });
  }

  const actionsTaken = [];
  const evaluatedAds = [];

  const ttAds = await fetchTikTokAds(
    userDoc?.tiktokAccessToken,
    userDoc?.tiktokAdvertiserId,
    userDoc,
    req.userPayload.shopDomain
  );
  const ttAdIds = ttAds.map((a) => a.ad_id).filter(Boolean);
  const ttReports = await fetchTikTokAdSpendAndConversions(
    userDoc?.tiktokAccessToken,
    userDoc?.tiktokAdvertiserId,
    ttAdIds,
    userDoc,
    req.userPayload.shopDomain
  );

  const reportMap = new Map();
  for (const row of ttReports) {
    const adId = String(row.dimensions?.ad_id || row.ad_id || '');
    const metrics = row.metrics || row;
    reportMap.set(adId, {
      spend: Number(metrics.spend || 0),
      sales: Number(metrics.conversion || 0),
    });
  }

  for (const ad of ttAds) {
    const adId = String(ad.ad_id);
    const stats = reportMap.get(adId) || { spend: 0, sales: 0 };
    const shouldKill = stats.spend >= threshold && stats.sales === 0;
    evaluatedAds.push({ platform: 'tiktok', adId, name: ad.ad_name || `TikTok Ad ${adId}`, ...stats, shouldKill });

    if (shouldKill && !dryRun) {
      await pauseTikTokAd(
        userDoc?.tiktokAccessToken,
        userDoc?.tiktokAdvertiserId,
        adId,
        userDoc,
        req.userPayload.shopDomain
      );
      actionsTaken.push({ platform: 'tiktok', adId, spend: stats.spend });
    }
  }

  const metaAds = await fetchMetaCampaignSpendAndSales(
    userDoc?.metaAccessToken,
    userDoc?.metaAdAccountId,
    userDoc
  );

  for (const ad of metaAds) {
    const shouldKill = ad.spend >= threshold && ad.sales === 0;
    evaluatedAds.push({ ...ad, name: ad.name || `Meta Ad ${ad.adId}`, shouldKill });

    if (shouldKill && !dryRun) {
      await pauseMetaAd(userDoc?.metaAccessToken, ad.adId, userDoc);
      actionsTaken.push({ platform: 'meta', adId: ad.adId, spend: ad.spend });
    }
  }

  const totalFlaggedSpend = evaluatedAds
    .filter((item) => item.shouldKill)
    .reduce((sum, item) => sum + Number(item.spend || 0), 0);

  return res.json({
    threshold,
    dryRun,
    evaluatedCount: evaluatedAds.length,
    killedCount: dryRun ? evaluatedAds.filter((a) => a.shouldKill).length : actionsTaken.length,
    estimatedSavedAmount: Number(totalFlaggedSpend.toFixed(2)),
    evaluatedAds,
    actionsTaken,
  });
});

app.post('/api/ai-ads/generate', async (req, res) => {
  const { product, language = 'English', country = 'US' } = req.body || {};
  if (!product) return res.status(400).json({ error: 'product is required' });

  const lang = SUPPORTED_LANGUAGES.includes(language) ? language : 'English';
  let headline = `${product} — Stop Scrolling & Save Today`;
  let caption = `Get ${product} shipped fast in ${country}. Proven demand with high daily utility.`;
  let creativeIdea = `Hook in first 2 seconds showing ${product} solving a real problem, followed by close-up demo and clear call-to-action.`;

  if (process.env.GEMINI_API_KEY) {
    try {
      const out = await callGeminiText(
        `Generate a viral ad HEADLINE, AD CAPTION, and AD CREATIVE IDEA for product "${product}" in market "${country}". Write ALL THREE strictly in ${lang}. Format strictly as:\nHEADLINE: ...\nCAPTION: ...\nCREATIVE_IDEA: ...`
      );
      const h = out.match(/HEADLINE:\s*(.+)/i);
      const c = out.match(/CAPTION:\s*(.+)/i);
      const cr = out.match(/CREATIVE_IDEA:\s*([\s\S]+)/i);
      if (h && h[1]) headline = h[1].trim();
      if (c && c[1]) caption = c[1].trim();
      if (cr && cr[1]) creativeIdea = cr[1].trim();
    } catch (_err) {
      // Keep direct values
    }
  }

  return res.json({
    product,
    language: lang,
    country,
    headline,
    caption,
    creativeIdea,
  });
});

// ============================================================================
// EMBEDDED DASHBOARD (ALL 17 FEATURES + LANGUAGE SELECTOR, DEFAULT ENGLISH)
// ============================================================================
app.get('/', (_req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AdPulse AI — Embedded Dashboard (17 Features)</title>
  <style>
    :root {
      --bg-main: #090c1c;
      --bg-card: #121733;
      --bg-card-2: #182047;
      --border: #2b356b;
      --primary: #6366f1;
      --accent: #8b5cf6;
      --text: #f8fafc;
      --muted: #a5b4fc;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
      background: radial-gradient(circle at top right, #1e1b4b 0%, var(--bg-main) 55%);
      color: var(--text);
      min-height: 100vh;
    }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 18px 14px 48px; }
    .topbar {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
      background: rgba(18, 23, 51, 0.94); border: 1px solid var(--border); border-radius: 14px;
      padding: 14px 18px; margin-bottom: 14px;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand-dot { width: 12px; height: 12px; border-radius: 50%; background: linear-gradient(135deg, #6366f1, #a855f7); }
    .brand h1 { font-size: 1.15rem; margin: 0; }
    .session-box { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .pill {
      background: rgba(99, 102, 241, 0.16); border: 1px solid rgba(129, 140, 248, 0.35);
      color: var(--muted); padding: 6px 12px; border-radius: 999px; font-size: 0.82rem;
    }
    .tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
    .tab-btn {
      background: var(--bg-card); color: var(--muted); border: 1px solid var(--border);
      padding: 9px 14px; border-radius: 10px; cursor: pointer; font-weight: 600; font-size: 0.84rem;
    }
    .tab-btn.active {
      background: linear-gradient(135deg, var(--primary), var(--accent));
      color: #fff; border-color: transparent;
    }
    .panel { display: none; }
    .panel.active { display: block; }
    .card {
      background: rgba(18, 23, 51, 0.92); border: 1px solid var(--border);
      border-radius: 14px; padding: 18px; margin-bottom: 16px;
    }
    .card h2 { margin: 0 0 6px; font-size: 1.12rem; }
    .sub { color: var(--muted); font-size: 0.86rem; margin: 0 0 14px; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
    input, select {
      background: #0c1026; color: var(--text); border: 1px solid var(--border);
      border-radius: 9px; padding: 10px 12px; font-size: 0.9rem; min-width: 140px;
    }
    button.btn {
      background: linear-gradient(135deg, var(--primary), var(--accent));
      color: #fff; border: none; border-radius: 9px; padding: 10px 15px;
      font-weight: 600; cursor: pointer; font-size: 0.88rem;
    }
    button.btn-secondary {
      background: var(--bg-card-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 9px; padding: 9px 13px; font-weight: 600; cursor: pointer; font-size: 0.84rem;
    }
    .grid-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 14px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
    .stat-box { background: var(--bg-card-2); border: 1px solid var(--border); border-radius: 12px; padding: 14px; }
    .stat-label { color: var(--muted); font-size: 0.8rem; }
    .stat-val { font-size: 1.35rem; font-weight: 700; margin-top: 4px; }
    .prod-card {
      background: var(--bg-card-2); border: 1px solid var(--border); border-radius: 13px;
      overflow: hidden; display: flex; flex-direction: column;
    }
    .prod-card img { width: 100%; height: 170px; object-fit: cover; background: #090c1c; }
    .prod-body { padding: 13px; display: flex; flex-direction: column; gap: 7px; flex: 1; }
    .prod-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .score-badge {
      background: rgba(16, 185, 129, 0.16); color: #6ee7b7; border: 1px solid rgba(16, 185, 129, 0.35);
      padding: 3px 9px; border-radius: 999px; font-size: 0.76rem; font-weight: 700;
    }
    .country-badge {
      background: rgba(139, 92, 246, 0.18); color: #ddd6fe; border: 1px solid rgba(139, 92, 246, 0.35);
      padding: 3px 9px; border-radius: 999px; font-size: 0.76rem; font-weight: 600;
    }
    a.ad-link { color: #93c5fd; font-size: 0.83rem; text-decoration: underline; word-break: break-all; }
    .script-box {
      background: #0b0f24; border: 1px solid var(--border); border-radius: 12px;
      padding: 15px; line-height: 1.65; font-size: 0.95rem; white-space: pre-wrap;
    }
    .error-banner {
      background: rgba(244, 63, 94, 0.14); border: 1px solid rgba(244, 63, 94, 0.45);
      color: #fecdd3; padding: 12px 14px; border-radius: 10px; font-size: 0.86rem; margin-bottom: 12px;
    }
    .fix-banner {
      background: rgba(59, 130, 246, 0.14); border: 1px solid rgba(96, 165, 250, 0.45);
      color: #bfdbfe; padding: 12px 14px; border-radius: 10px; font-size: 0.85rem; margin-bottom: 12px;
    }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 0.86rem; }
    th, td { padding: 10px 12px; border-bottom: 1px solid var(--border); text-align: left; }
    th { color: var(--muted); font-weight: 600; }
    .table-wrap { overflow-x: auto; }
    .tag-kill { color: #fda4af; background: rgba(244, 63, 94, 0.16); padding: 3px 8px; border-radius: 6px; font-weight: 600; }
    .tag-safe { color: #6ee7b7; background: rgba(16, 185, 129, 0.16); padding: 3px 8px; border-radius: 6px; font-weight: 600; }
    .plans-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
    .plan-card {
      background: var(--bg-card-2); border: 1px solid var(--border); border-radius: 13px;
      padding: 16px; display: flex; flex-direction: column; justify-content: space-between; gap: 12px;
    }
    .plan-price { font-size: 1.45rem; font-weight: 700; color: #c4b5fd; }
    .toast {
      position: fixed; bottom: 18px; right: 18px; background: #1e1b4b; color: #fff;
      border: 1px solid #818cf8; padding: 10px 16px; border-radius: 10px; font-size: 0.86rem;
      display: none; z-index: 99;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="brand">
        <span class="brand-dot"></span>
        <h1>AdPulse AI</h1>
      </div>
      <div class="session-box">
        <span id="sessionBadge" class="pill">Checking session...</span>
        <button id="sessionBtn" class="btn" type="button" onclick="createSession(true)">Start / Refresh Session</button>
      </div>
    </div>

    <div class="tabs" role="tablist">
      <button class="tab-btn active" type="button" onclick="switchTab('radar', this)">1–5,13 Markets + Spy</button>
      <button class="tab-btn" type="button" onclick="switchTab('creative', this)">6–9 Script + MP3 Voice</button>
      <button class="tab-btn" type="button" onclick="switchTab('guard', this)">10–12 Ad Guard + Auto-Pause</button>
      <button class="tab-btn" type="button" onclick="switchTab('aiads', this)">17 AI Ads Generate</button>
      <button class="tab-btn" type="button" onclick="switchTab('connect', this)">14,16 Shopify OAuth + Plans</button>
    </div>

    <section id="tab-radar" class="panel active">
      <div class="card">
        <h2>20+ Countries, Meta & TikTok Ad Spy, Winning Score, Direct Link & Fallback</h2>
        <p class="sub">Fetches across 20+ markets with Winning Score, Direct Ad Link, and automatic TikTok+Meta fallback.</p>
        <div class="controls">
          <input id="wpQuery" type="text" value="portable blender" placeholder="Product keyword..." />
          <input id="wpCountries" type="text" value="US,GB,FR,DE,AE,SA,CA,AU,NL,SE,CH,ES,IT,BE,NO,DK,SG,QA,KW,NZ" placeholder="20+ Country codes..." />
          <button class="btn" type="button" onclick="scanMarkets()">Scan 20+ Markets</button>
          <button class="btn-secondary" type="button" onclick="runAdSpy()">Meta + TikTok Spy</button>
        </div>
        <div id="spyBannerBox"></div>
        <div id="marketCards" class="grid-cards"></div>
      </div>
    </section>

    <section id="tab-creative" class="panel">
      <div class="card">
        <h2>Local Slang Generator + 20-Sec Viral Script + ElevenLabs Instant MP3</h2>
        <p class="sub">Choose any language (English default; Urdu is never forced) and generate script + instant MP3 voice.</p>
        <div class="controls">
          <input id="crProduct" type="text" value="wireless car vacuum" placeholder="Product name..." />
          <input id="crCountry" type="text" value="US" style="max-width:95px;" placeholder="Country" />
          <select id="crLanguage">
            <option value="English" selected>English (Default)</option>
            <option value="Urdu">Urdu</option>
            <option value="Arabic">Arabic</option>
            <option value="Hindi">Hindi</option>
            <option value="Pashto">Pashto</option>
            <option value="Punjabi">Punjabi</option>
          </select>
          <input id="crSlang" type="text" value="local street slang" placeholder="Local slang style..." />
          <input id="crVoiceId" type="text" placeholder="ElevenLabs Voice ID (optional)" />
          <button class="btn" type="button" onclick="generateScriptAndMp3()">Generate Script + MP3</button>
        </div>
        <div id="crErrorBox"></div>
        <div class="controls" style="justify-content:space-between;margin-bottom:8px;">
          <strong>20-Sec Viral Script</strong>
          <button class="btn-secondary" type="button" onclick="copyScript()">Copy Script</button>
        </div>
        <div id="scriptBox" class="script-box">Select language and click Generate Script + MP3.</div>
        <div id="mp3Box" style="margin-top:12px;"></div>
      </div>
    </section>

    <section id="tab-guard" class="panel">
      <div class="card">
        <h2>Real-Time Ad Guard + Auto-Pause $25 Rule + Custom Limit</h2>
        <p class="sub">Default rule pauses ads spending $25+ with 0 sales, or enter your own custom $ limit.</p>
        <div class="controls">
          <input id="akLimit" type="number" value="25" min="1" style="max-width:130px;" placeholder="Custom $ Limit" />
          <button class="btn" type="button" onclick="runAdGuard(true)">Check Ad Guard (Dry)</button>
          <button class="btn-secondary" type="button" onclick="runAdGuard(false)">Auto-Pause Now</button>
        </div>
        <div class="grid-3">
          <div class="stat-box"><div class="stat-label">Active Limit</div><div id="akActiveLimit" class="stat-val">$25</div></div>
          <div class="stat-box"><div class="stat-label">Ads Checked</div><div id="akChecked" class="stat-val">0</div></div>
          <div class="stat-box"><div class="stat-label">Auto-Paused</div><div id="akPaused" class="stat-val">0</div></div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Platform</th><th>Ad</th><th>Spend</th><th>Sales</th><th>Action</th></tr></thead>
            <tbody id="akTableBody"><tr><td colspan="5">Run Ad Guard to inspect live ads.</td></tr></tbody>
          </table>
        </div>
      </div>
    </section>

    <section id="tab-aiads" class="panel">
      <div class="card">
        <h2>AI Ads Generate — Headline + Caption + Ad Creative Idea</h2>
        <p class="sub">Enter product and select language to generate Headline, Caption, and Ad Creative Idea.</p>
        <div class="controls">
          <input id="aiProduct" type="text" value="posture corrector belt" placeholder="Product name..." />
          <input id="aiCountry" type="text" value="US" style="max-width:95px;" placeholder="Country" />
          <select id="aiLang">
            <option value="English" selected>English (Default)</option>
            <option value="Urdu">Urdu</option>
            <option value="Arabic">Arabic</option>
            <option value="Hindi">Hindi</option>
            <option value="Pashto">Pashto</option>
            <option value="Punjabi">Punjabi</option>
          </select>
          <button class="btn" type="button" onclick="generateAiAdPack()">Generate AI Ad</button>
        </div>
        <div id="aiAdOutput" class="script-box">Enter product name and click Generate AI Ad.</div>
      </div>
    </section>

    <section id="tab-connect" class="panel">
      <div class="card">
        <h2>Shopify OAuth Login & Auto Token Refresh</h2>
        <p class="sub">Connect Shopify via OAuth and trigger token refresh check.</p>
        <div class="controls">
          <input id="oauthShop" type="text" placeholder="your-store.myshopify.com" />
          <button class="btn" type="button" onclick="startShopifyOAuth()">Shopify OAuth Login</button>
          <button class="btn-secondary" type="button" onclick="refreshTokensNow()">Refresh Tokens Now</button>
        </div>
        <div id="oauthStatusBox" class="script-box">Enter .myshopify.com domain for OAuth or check token refresh.</div>
      </div>

      <div class="card">
        <h2>3-Day Trial + 3 Plans</h2>
        <p class="sub">All plans start with a 3-Day Free Trial.</p>
        <div class="plans-grid">
          <div class="plan-card">
            <div><h3>3-Day Trial</h3><div class="plan-price">$0</div><div class="sub">3-day trial access</div></div>
            <button class="btn" type="button" onclick="selectPlan('TRIAL')">Activate Trial</button>
          </div>
          <div class="plan-card">
            <div><h3>STARTER</h3><div class="plan-price">$19/mo</div><div class="sub">Includes 3-day trial</div></div>
            <button class="btn" type="button" onclick="selectPlan('STARTER')">Choose STARTER</button>
          </div>
          <div class="plan-card">
            <div><h3>PRO</h3><div class="plan-price">$39/mo</div><div class="sub">Includes 3-day trial</div></div>
            <button class="btn" type="button" onclick="selectPlan('PRO')">Choose PRO</button>
          </div>
          <div class="plan-card">
            <div><h3>ULTRA</h3><div class="plan-price">$99/mo</div><div class="sub">Includes 3-day trial</div></div>
            <button class="btn" type="button" onclick="selectPlan('ULTRA')">Choose ULTRA</button>
          </div>
        </div>
        <div id="planStatusBox" class="script-box" style="margin-top:14px;">Current plan: TRIAL</div>
      </div>
    </section>
  </div>

  <div id="toast" class="toast"></div>

  <script>
    const TOKEN_KEY = 'adpulse_jwt';
    let authToken = localStorage.getItem(TOKEN_KEY) || '';

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      clearTimeout(window.__toastTimer);
      window.__toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2800);
    }

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function switchTab(tabId, btnEl) {
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      const target = document.getElementById('tab-' + tabId);
      if (target) target.classList.add('active');
      if (btnEl) btnEl.classList.add('active');
    }

    async function createSession(notify = false) {
      try {
        const res = await fetch('/api/auth/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        const data = await res.json();
        if (res.ok && data.token) {
          authToken = data.token;
          localStorage.setItem(TOKEN_KEY, authToken);
          const plan = data.user?.plan || 'TRIAL';
          document.getElementById('sessionBadge').textContent = 'Session Active • ' + plan;
          document.getElementById('planStatusBox').textContent = 'Current plan: ' + plan;
          if (notify) showToast('Session ready');
          return true;
        }
        return false;
      } catch (_err) {
        return false;
      }
    }

    async function ensureAuth() {
      if (!authToken) return await createSession(false);
      return true;
    }

    function authHeaders(extra = {}) {
      return {
        ...extra,
        ...(authToken ? { Authorization: 'Bearer ' + authToken } : {})
      };
    }

    function renderResultCards(items) {
      const container = document.getElementById('marketCards');
      if (!items.length) {
        container.innerHTML = '<div class="stat-box">No items returned.</div>';
        return;
      }
      container.innerHTML = items.slice(0, 24).map((item) => \`
        <div class="prod-card">
          \${item.photo ? '<img src="' + escapeHtml(item.photo) + '" alt="' + escapeHtml(item.headline || 'Item') + '" loading="lazy" />' : ''}
          <div class="prod-body">
            <div class="prod-top">
              <span class="country-badge">\${escapeHtml(item.country || 'US')}</span>
              <span class="score-badge">Score \${Number(item.winningScore || 75)}/99</span>
            </div>
            <strong>\${escapeHtml(item.headline || 'Ad / Product')}</strong>
            \${item.price ? '<div style="color:#6ee7b7;font-weight:700;">' + escapeHtml(item.price) + '</div>' : ''}
            <div style="color:var(--muted);font-size:0.82rem;">\${escapeHtml(item.advertiserName || item.source || '')}</div>
            \${item.adLink ? '<a class="ad-link" target="_blank" rel="noopener" href="' + escapeHtml(item.adLink) + '">Direct Ad Link</a>' : ''}
          </div>
        </div>
      \`).join('');
    }

    async function scanMarkets() {
      if (!(await ensureAuth())) return;
      const q = encodeURIComponent(document.getElementById('wpQuery').value.trim() || 'portable blender');
      const countries = encodeURIComponent(document.getElementById('wpCountries').value.trim());
      document.getElementById('spyBannerBox').innerHTML = '';
      document.getElementById('marketCards').innerHTML = '<div class="stat-box">Scanning markets...</div>';

      const res = await fetch('/api/winning-products?q=' + q + '&countries=' + countries, {
        headers: authHeaders()
      });
      const data = await res.json();
      if (!res.ok) {
        document.getElementById('spyBannerBox').innerHTML = '<div class="error-banner">' + escapeHtml(data.error || 'Error') + '</div>';
        return;
      }

      const list = [];
      for (const m of (data.markets || [])) {
        for (const p of (m.products || [])) {
          list.push(p);
        }
      }
      renderResultCards(list);
    }

    async function runAdSpy() {
      if (!(await ensureAuth())) return;
      const q = encodeURIComponent(document.getElementById('wpQuery').value.trim() || 'portable blender');
      const bannerBox = document.getElementById('spyBannerBox');
      bannerBox.innerHTML = '';
      document.getElementById('marketCards').innerHTML = '<div class="stat-box">Spying Meta + TikTok ads...</div>';

      const res = await fetch('/api/ad-spy?q=' + q + '&country=US', { headers: authHeaders() });
      const data = await res.json();

      let banners = '';
      if (data.errorBanner) {
        banners += '<div class="error-banner"><strong>Meta Spy Error:</strong> ' + escapeHtml(data.errorBanner) + '</div>';
      }
      if (data.fixSuggestion) {
        banners += '<div class="fix-banner"><strong>Fix:</strong> ' + escapeHtml(data.fixSuggestion) + '</div>';
      }
      if (data.tiktokErrorBanner) {
        banners += '<div class="error-banner"><strong>TikTok Spy Note:</strong> ' + escapeHtml(data.tiktokErrorBanner) + '</div>';
      }
      bannerBox.innerHTML = banners;
      renderResultCards(data.ads || []);
    }

    async function generateScriptAndMp3() {
      if (!(await ensureAuth())) return;
      const product = document.getElementById('crProduct').value.trim();
      const country = document.getElementById('crCountry').value.trim() || 'US';
      const language = document.getElementById('crLanguage').value || 'English';
      const slang = document.getElementById('crSlang').value.trim() || 'local street slang';
      const voiceId = document.getElementById('crVoiceId').value.trim();

      document.getElementById('crErrorBox').innerHTML = '';
      document.getElementById('mp3Box').innerHTML = '';
      document.getElementById('scriptBox').textContent = 'Generating ' + language + ' script...';

      const res = await fetch('/api/creative/script-and-voice', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ product, country, language, slang, voiceId: voiceId || undefined })
      });
      const data = await res.json();

      if (!res.ok) {
        document.getElementById('crErrorBox').innerHTML = '<div class="error-banner">' + escapeHtml(data.error || 'Failed') + '</div>';
        document.getElementById('scriptBox').textContent = '';
        return;
      }

      document.getElementById('scriptBox').textContent = data.script || '';
      if (data.voiceError) {
        document.getElementById('crErrorBox').innerHTML = '<div class="error-banner">' + escapeHtml(data.voiceError) + '</div>';
      }
      if (data.audioBase64) {
        document.getElementById('mp3Box').innerHTML =
          '<audio controls autoplay style="width:100%;" src="data:audio/mpeg;base64,' + data.audioBase64 + '"></audio>';
      }
    }

    function copyScript() {
      const txt = document.getElementById('scriptBox').textContent || '';
      if (!txt.trim()) return;
      navigator.clipboard?.writeText(txt).then(() => showToast('Script copied'));
    }

    async function runAdGuard(dryRun) {
      if (!(await ensureAuth())) return;
      const limit = Number(document.getElementById('akLimit').value || 25);
      const res = await fetch('/api/auto-kill/run', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ maxSpendWithoutSales: limit, dryRun })
      });
      const data = await res.json();
      document.getElementById('akActiveLimit').textContent = '$' + limit;
      document.getElementById('akChecked').textContent = String(data.evaluatedCount ?? 0);
      document.getElementById('akPaused').textContent = String(data.killedCount ?? 0);

      const rows = data.evaluatedAds || [];
      const tbody = document.getElementById('akTableBody');
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="5">No live ads evaluated on connected accounts.</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map((r) => \`
        <tr>
          <td>\${escapeHtml((r.platform || '').toUpperCase())}</td>
          <td>\${escapeHtml(r.name || r.adId)}</td>
          <td>$\${Number(r.spend || 0).toFixed(2)}</td>
          <td>\${Number(r.sales || 0)}</td>
          <td><span class="\${r.shouldKill ? 'tag-kill' : 'tag-safe'}">\${r.shouldKill ? (dryRun ? 'WOULD PAUSE' : 'PAUSED') : 'ACTIVE'}</span></td>
        </tr>
      \`).join('');
    }

    async function generateAiAdPack() {
      if (!(await ensureAuth())) return;
      const product = document.getElementById('aiProduct').value.trim();
      const country = document.getElementById('aiCountry').value.trim() || 'US';
      const language = document.getElementById('aiLang').value || 'English';
      document.getElementById('aiAdOutput').textContent = 'Generating Headline, Caption & Creative Idea...';

      const res = await fetch('/api/ai-ads/generate', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ product, country, language })
      });
      const data = await res.json();
      if (!res.ok) {
        document.getElementById('aiAdOutput').textContent = 'Error: ' + (data.error || 'Failed');
        return;
      }
      document.getElementById('aiAdOutput').textContent =
        'HEADLINE: ' + data.headline + '\n\n' +
        'CAPTION: ' + data.caption + '\n\n' +
        'AD CREATIVE IDEA: ' + data.creativeIdea;
    }

    async function startShopifyOAuth() {
      const shop = document.getElementById('oauthShop').value.trim();
      if (!shop) {
        showToast('Enter shop domain first');
        return;
      }
      const res = await fetch('/api/shopify/auth?shop=' + encodeURIComponent(shop));
      const data = await res.json();
      if (res.ok && data.authUrl) {
        window.location.href = data.authUrl;
      } else {
        document.getElementById('oauthStatusBox').textContent = data.error || 'OAuth unavailable';
      }
    }

    async function refreshTokensNow() {
      if (!(await ensureAuth())) return;
      const res = await fetch('/api/tokens/refresh-now', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' })
      });
      const data = await res.json();
      document.getElementById('oauthStatusBox').textContent =
        'TikTok: ' + (data.results?.tiktok || '-') + ' | Meta: ' + (data.results?.meta || '-');
      showToast('Token refresh run completed');
    }

    async function selectPlan(plan) {
      if (!(await ensureAuth())) return;
      const res = await fetch('/api/billing/subscribe', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ plan })
      });
      const data = await res.json();
      if (data.confirmationUrl) {
        window.location.href = data.confirmationUrl;
        return;
      }
      document.getElementById('planStatusBox').textContent = data.message || ('Plan: ' + plan);
      document.getElementById('sessionBadge').textContent = 'Session Active • ' + (data.plan || plan);
      showToast('Plan updated: ' + plan);
    }

    (async function init() {
      if (authToken) {
        document.getElementById('sessionBadge').textContent = 'Session Token Ready';
      } else {
        await createSession(false);
      }
    })();
  </script>
</body>
</html>`);
});

module.exports = app;
