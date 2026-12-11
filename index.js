/**
 * AdPulse AI - Full Backend & Embedded Frontend Server (Node.js / Express)
 * Entry point: index.js (Vercel Serverless Ready)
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
// MONGODB CONNECTION, SCHEMAS & IN-MEMORY FALLBACK (NEVER CRASHES WITHOUT DB)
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
    metaAccessToken: process.env.META_ACCESS_TOKEN || '',
    metaAdAccountId: process.env.META_AD_ACCOUNT_ID || '',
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
  if (!isMongoConfigured()) {
    return null;
  }
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }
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
    storeUrl: String,
    storeApiKey: String,
    storeApiSecret: String,
    tiktokShopId: String,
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
      // Fall through to memory store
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
  if (conn && mongoose.connection.readyState === 1 && userDoc && userDoc._id && userDoc._id !== 'local-dev-user' && typeof userDoc.save === 'function') {
    await userDoc.save().catch(() => {});
  }
}

app.use('/api', async (_req, _res, next) => {
  await ensureMongoConnected();
  return next();
});

// ============================================================================
// TOKEN REFRESH LOGGING & PLAN QUOTA HELPERS
// ============================================================================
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

  if (type === 'script') {
    currentUsage.scriptsUsed = used + 1;
  } else if (type === 'voice') {
    currentUsage.voicesUsed = used + 1;
  } else if (type === 'winning_products') {
    currentUsage.winningProductsToday = used + 1;
  }

  activeUser.usage = currentUsage;
  memoryStore.user.usage = { ...currentUsage };

  const conn = await ensureMongoConnected();
  if (conn && mongoose.connection.readyState === 1 && activeUser._id && activeUser._id !== 'local-dev-user' && typeof activeUser.save === 'function') {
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

// ============================================================================
// AUTH MIDDLEWARE & SHOPIFY / WOOCOMMERCE HELPERS
// ============================================================================
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: Bearer token required' });
  }
  try {
    req.userPayload = jwt.verify(token, JWT_SECRET);
    return next();
  } catch (err) {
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
  if (publicApiPaths.includes(req.path)) {
    return next();
  }
  return requireAuth(req, res, next);
});

function verifyShopifyHmac(req) {
  const secret = process.env.SHOPIFY_API_SECRET;
  const hmacHeader = req.get('X-Shopify-Hmac-Sha256') || req.query.hmac;
  if (!secret || !hmacHeader) {
    return false;
  }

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
  if (a.length !== b.length) {
    return false;
  }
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
      if (userDoc) {
        await saveUserState(userDoc, { shopifyTokenInvalid: true });
      }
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
        appSubscription {
          id
          status
        }
        confirmationUrl
        userErrors {
          field
          message
        }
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
  if (name.includes('ULTRA') || amount >= 99) {
    return 'ULTRA';
  }
  if (name.includes('PRO') || amount >= 39) {
    return 'PRO';
  }
  return 'STARTER';
}

async function createWooProduct({
  storeUrl,
  consumerKey,
  consumerSecret,
  title,
  price,
  description,
  imageUrl,
}) {
  if (!storeUrl || !consumerKey || !consumerSecret) {
    throw new Error('WooCommerce storeUrl, storeApiKey, and storeApiSecret are required');
  }

  const baseUrl = String(storeUrl).replace(/\/+$/, '');
  const endpoint = `${baseUrl}/wp-json/wc/v3/products`;

  const payload = {
    name: String(title),
    type: 'simple',
    regular_price: String(price),
    description: String(description || `<p>Winning product: ${title}</p>`),
    status: 'publish',
    ...(imageUrl ? { images: [{ src: String(imageUrl) }] } : {}),
  };

  const response = await axios.post(endpoint, payload, {
    params: {
      consumer_key: consumerKey,
      consumer_secret: consumerSecret,
    },
    headers: {
      'Content-Type': 'application/json',
    },
  });

  return response.data;
}
// ============================================================================
// TIKTOK & META TOKEN REFRESH, AD SPY, AUTO-KILL & AI HELPERS
// ============================================================================
let activeTikTokRefreshPromise = null;

function isTikTokTokenExpiredOrUnauthorized(err) {
  const status = err?.response?.status;
  const apiCode = err?.response?.data?.code;
  const msg = String(err?.response?.data?.message || err?.message || '').toLowerCase();

  return (
    status === 401 ||
    apiCode === 40100 ||
    apiCode === 40101 ||
    (msg.includes('access token') && (msg.includes('expired') || msg.includes('invalid')))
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

  if (activeTikTokRefreshPromise) {
    return activeTikTokRefreshPromise;
  }

  activeTikTokRefreshPromise = (async () => {
    const clientKey = process.env.TIKTOK_CLIENT_KEY;
    const clientSecret = process.env.TIKTOK_CLIENT_SECRET;
    const refreshToken =
      overrideRefreshToken || userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN;

    if (!clientKey || !clientSecret || !refreshToken) {
      await appendTokenRefreshLog(userDoc, 'tiktok', false);
      throw new Error(
        'Missing TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, or TIKTOK_REFRESH_TOKEN for token refresh'
      );
    }

    try {
      const params = new URLSearchParams({
        grant_type: 'refresh_token',
        client_key: clientKey,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      });

      const response = await axios.post(TIKTOK_REFRESH_URL, params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      });

      const payload = response.data?.data || response.data || {};
      const newAccessToken = payload.access_token;
      const newRefreshToken = payload.refresh_token || refreshToken;
      const expiresInSec = Number(payload.expires_in || 86400);
      const nowMs = Date.now();
      const expiresAtDate = new Date(nowMs + expiresInSec * 1000);
      const refreshedAtDate = new Date(nowMs);

      if (!newAccessToken) {
        throw new Error(
          `TikTok refresh response did not contain access_token: ${JSON.stringify(response.data)}`
        );
      }

      process.env.TIKTOK_ACCESS_TOKEN = newAccessToken;
      process.env.TIKTOK_TOKEN_EXPIRES_AT = String(expiresAtDate.getTime());
      if (newRefreshToken) {
        process.env.TIKTOK_REFRESH_TOKEN = newRefreshToken;
      }

      await persistTikTokTokensToMongo({
        userDoc,
        shopDomain,
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        expiresAt: expiresAtDate,
        refreshedAt: refreshedAtDate,
      });

      console.log('TikTok token refreshed');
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
    if (!Number.isNaN(expiresAtMs) && expiresAtMs - Date.now() < 5 * 60 * 1000) {
      try {
        return await refreshTikTokToken({ userDoc, shopDomain });
      } catch (err) {
        console.error('[TikTok Proactive Refresh Failed]:', err.message);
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
  let tokenToUse = await getValidTikTokToken({
    userDoc,
    shopDomain,
    fallbackToken: initialToken || process.env.TIKTOK_ACCESS_TOKEN,
  });

  try {
    return await requestFn(tokenToUse);
  } catch (err) {
    if (!isTikTokTokenExpiredOrUnauthorized(err)) {
      throw err;
    }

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

  if (activeMetaRefreshPromise) {
    return activeMetaRefreshPromise;
  }

  activeMetaRefreshPromise = (async () => {
    const oldToken =
      currentToken || userDoc?.metaAccessToken || process.env.META_ACCESS_TOKEN || '';
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;

    if (!appId || !appSecret || !oldToken) {
      return oldToken;
    }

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

      console.log('Meta token refreshed');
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

function buildDemoProducts({ query = 'winning product', country = 'US' }) {
  const cleanQuery = String(query || 'Trending Product').trim();
  return [
    {
      id: `demo-1-${country}`,
      source: 'Demo Radar Feed',
      country,
      advertiserName: 'NovaHome Studio',
      headline: `${cleanQuery} — Viral Desk & Room Upgrade`,
      body: `High-engagement short video hook showing instant setup and real-life results for ${cleanQuery}.`,
      photo: 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=600&q=80',
      adLink: 'https://www.facebook.com/ads/library/',
      winningScore: 92,
      estDailySpend: '$140/day',
    },
    {
      id: `demo-2-${country}`,
      source: 'Demo Radar Feed',
      country,
      advertiserName: 'PulseGear Labs',
      headline: `Smart ${cleanQuery} Pro — 2x Faster Daily Routine`,
      body: `Problem-solution creative highlighting time savings, portable design, and strong checkout velocity.`,
      photo: 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=600&q=80',
      adLink: 'https://www.facebook.com/ads/library/',
      winningScore: 86,
      estDailySpend: '$95/day',
    },
    {
      id: `demo-3-${country}`,
      source: 'Demo Radar Feed',
      country,
      advertiserName: 'AuraLiving Direct',
      headline: `Why Buyers Pick This ${cleanQuery} Over Standard Gear`,
      body: `Side-by-side comparison hook with clear value proposition and fast shipping guarantee.`,
      photo: 'https://images.unsplash.com/photo-1526170375885-4d8ecf77b99f?auto=format&fit=crop&w=600&q=80',
      adLink: 'https://www.facebook.com/ads/library/',
      winningScore: 78,
      estDailySpend: '$68/day',
    },
  ];
}

async function fetchTikTokAds(accessToken, advertiserId, userDoc = null, shopDomain = null) {
  const advId = advertiserId || userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const startingToken = await getValidTikTokToken({
    userDoc,
    shopDomain,
    fallbackToken: accessToken || process.env.TIKTOK_ACCESS_TOKEN,
  });
  if (!startingToken || !advId) {
    return [];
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
          params: {
            advertiser_id: advId,
            page_size: 100,
          },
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
  if (!startingToken || !advId) {
    return [];
  }

  const today = new Date().toISOString().slice(0, 10);
  const filteringArray =
    adIds.length > 0
      ? [
          {
            field_name: 'ad_ids',
            filter_type: 'IN',
            filter_value: JSON.stringify(adIds.map(String)),
          },
        ]
      : [
          {
            field_name: 'ad_status',
            filter_type: 'IN',
            filter_value: JSON.stringify(['AD_STATUS_DELIVERY_OK']),
          },
        ];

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
    console.error(
      '[TikTok Report Error]: Failed to fetch spend & conversions:',
      err.response?.data || err.message
    );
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
        {
          advertiser_id: advId,
          ad_ids: [String(adId)],
          opt_status: 'DISABLE',
        },
        {
          headers: {
            'Access-Token': token,
            'Content-Type': 'application/json',
          },
        }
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
      ads: buildDemoProducts({ query, country }),
      usedDemo: true,
      notice: 'Meta Ad Library token not configured — showing Demo Ads.',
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
    if (!rows.length) {
      return {
        ads: buildDemoProducts({ query, country }),
        usedDemo: true,
        notice: `No live Meta Ad Library rows returned for ${country} — showing Demo Ads.`,
      };
    }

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
        photo: 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=600&q=80',
        adLink: item.ad_snapshot_url || '',
        winningScore: score,
      };
    });

    return { ads: mapped, usedDemo: false, notice: '' };
  } catch (err) {
    const rawMsg = String(err.response?.data?.error?.message || err.response?.data?.message || err.message || '');
    console.error(`[Meta Ad Library Error - ${country}]:`, rawMsg);
    const needsApproval = rawMsg.toLowerCase().includes('commercial content') || rawMsg.toLowerCase().includes('permission');
    return {
      ads: buildDemoProducts({ query, country }),
      usedDemo: true,
      notice: needsApproval
        ? 'Meta Ad Library requires Commercial Content API approval — showing Demo Ads.'
        : `Meta Ad Library unavailable (${rawMsg || 'API fallback'}) — showing Demo Ads.`,
    };
  }
}

async function fetchMetaCampaignSpendAndSales(accessToken, adAccountId, userDoc = null) {
  const token = await getValidMetaToken({
    userDoc,
    fallbackToken: accessToken || process.env.META_ACCESS_TOKEN,
  });
  const rawAccount = adAccountId || userDoc?.metaAdAccountId || process.env.META_AD_ACCOUNT_ID;
  if (!token || !rawAccount) {
    return [];
  }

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
    {
      params: {
        access_token: token,
        status: 'PAUSED',
      },
    }
  );
  return response.data;
}

function buildFallbackScript({ product, country = 'US' }) {
  return `[Urdu / ${country} Hook] Kya aapne "${product}" dekha hai? Sirf chand seconds mein kaam asaan kar deta hai! Agar aap ${country} market ke liye viral product dhoondh rahe hain, toh iska hook aur demo abhi test karein — stock aur ad spend dono smart tareeqay se manage honge!`;
}

async function generateLocalSlangScript({ product, country = 'US', tone = 'punchy street slang' }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return buildFallbackScript({ product, country });
  }

  try {
    const prompt = `Write a 20-second viral video ad script for the product "${product}" tailored to ${country} using authentic local street slang and ${tone}. Keep it punchy, spoken-word ready, under 65 words.`;

    const response = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      {
        contents: [{ parts: [{ text: prompt }] }],
      }
    );

    return (
      response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
      buildFallbackScript({ product, country })
    );
  } catch (err) {
    console.warn('[Gemini Fallback]:', err.response?.data || err.message);
    return buildFallbackScript({ product, country });
  }
}

async function generateElevenLabsVoiceBase64(text, voiceId) {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  const targetVoice = voiceId || process.env.ELEVENLABS_VOICE_ID;
  if (!apiKey || !targetVoice) {
    return null;
  }

  try {
    const response = await axios.post(
      `https://api.elevenlabs.io/v1/text-to-speech/${targetVoice}`,
      {
        text,
        model_id: 'eleven_multilingual_v2',
      },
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
  } catch (err) {
    console.warn('[ElevenLabs Fallback]:', err.response?.data || err.message);
    return null;
  }
}
// ============================================================================
// API ROUTES & 5-TAB EMBEDDED FRONTEND (VERCEL SERVERLESS EXPORT)
// ============================================================================
app.get('/api/health', async (req, res) => {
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
    const users = conn && mongoose.connection.readyState === 1 ? await User.find({}).limit(50) : [memoryStore.user];
    for (const u of users) {
      await getValidTikTokToken({ userDoc: u });
      await getValidMetaToken({ userDoc: u });
    }
    console.log('[External Cron] Checked all tokens');
    return res.json({
      ok: true,
      checked: users.length,
      time: new Date(),
    });
  } catch (e) {
    console.log('[External Cron] Error', e.message);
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
      expiresAt: ttExpiresAt ? new Date(ttExpiresAt).toISOString() : null,
      daysLeft: ttDaysLeft,
      autoRefresh: true,
    },
    meta: {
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

app.post('/api/store/connect', async (req, res) => {
  const {
    shopDomain,
    platform,
    storeUrl,
    storeApiKey,
    storeApiSecret,
    tiktokShopId,
    shopifyAccessToken,
    tiktokAccessToken,
    tiktokRefreshToken,
    tiktokAdvertiserId,
    metaAccessToken,
    metaAdAccountId,
    autoKillThreshold,
  } = req.body || {};

  const targetShop =
    shopDomain || storeUrl || req.userPayload.shopDomain || 'demo-store.myshopify.com';
  const updates = {
    shopDomain: targetShop,
    ...(platform ? { platform } : {}),
    ...(storeUrl ? { storeUrl } : {}),
    ...(storeApiKey ? { storeApiKey } : {}),
    ...(storeApiSecret ? { storeApiSecret } : {}),
    ...(tiktokShopId ? { tiktokShopId } : {}),
    ...(shopifyAccessToken ? { shopifyAccessToken, shopifyTokenInvalid: false } : {}),
    ...(tiktokAccessToken ? { tiktokAccessToken } : {}),
    ...(tiktokRefreshToken ? { tiktokRefreshToken } : {}),
    ...(tiktokAdvertiserId ? { tiktokAdvertiserId } : {}),
    ...(metaAccessToken ? { metaAccessToken } : {}),
    ...(metaAdAccountId ? { metaAdAccountId } : {}),
    ...(typeof autoKillThreshold === 'number' ? { autoKillThreshold } : {}),
  };

  await saveUserState(memoryStore.user, updates);

  let savedUser = memoryStore.user;
  const conn = await ensureMongoConnected();
  if (conn && mongoose.connection.readyState === 1) {
    const dbSaved = await User.findOneAndUpdate(
      { shopDomain: targetShop },
      { $set: updates, $setOnInsert: { shopDomain: targetShop } },
      { upsert: true, new: true }
    ).catch(() => null);
    if (dbSaved) savedUser = dbSaved;
  }

  return res.json({
    connected: true,
    shopDomain: targetShop,
    user: savedUser,
  });
});

app.get('/api/store/status', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const platform = userDoc?.platform || 'shopify';
  const shopDomain = userDoc?.shopDomain || req.userPayload.shopDomain || null;
  const storeUrl = userDoc?.storeUrl || (shopDomain ? `https://${shopDomain}` : null);
  const plan = userDoc?.plan || req.userPayload.plan || 'TRIAL';

  return res.json({
    connected: Boolean(
      userDoc?.shopifyAccessToken ||
        process.env.SHOPIFY_ACCESS_TOKEN ||
        (userDoc?.storeUrl && userDoc?.storeApiKey) ||
        shopDomain
    ),
    platform,
    shopDomain,
    storeUrl,
    tiktokShopId: userDoc?.tiktokShopId || null,
    tiktokAdvertiserId: userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID || null,
    metaAdAccountId: userDoc?.metaAdAccountId || process.env.META_AD_ACCOUNT_ID || null,
    autoKillThreshold: userDoc?.autoKillThreshold ?? 25,
    plan,
    usage: userDoc?.usage || {
      scriptsUsed: 0,
      voicesUsed: 0,
      winningProductsToday: 0,
      lastWinningProductsDate: new Date().toISOString().slice(0, 10),
    },
  });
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
  if (!shop || !code) {
    return res.status(400).send('Missing shop or code in Shopify callback');
  }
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
    return res
      .status(400)
      .json({ error: 'Invalid plan. Choose TRIAL, STARTER, PRO, or ULTRA.' });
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
              `${req.protocol}://${req.get('host')}/?shop=${encodeURIComponent(
                targetShop
              )}&billing=${plan}`,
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
      console.error('[Shopify Billing Error]:', err.response?.data || err.message);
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
  if (!verifyShopifyHmac(req)) {
    return res.status(401).json({ error: 'Invalid HMAC signature' });
  }

  const shopDomain = req.get('X-Shopify-Shop-Domain') || req.body?.shop_domain;
  const subPayload = req.body?.app_subscription || req.body || {};
  const status = String(subPayload.status || '').toUpperCase();

  let nextPlan = null;
  if (status === 'ACTIVE') {
    nextPlan = resolveSubscriptionPlanFromWebhook(subPayload);
  } else if (status === 'CANCELLED') {
    nextPlan = 'TRIAL';
  }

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
            ...(subPayload.admin_graphql_api_id
              ? { shopifySubscriptionId: subPayload.admin_graphql_api_id }
              : {}),
          },
        }).catch(() => {});
      }
    }
  }

  return res.status(200).json({
    ok: true,
    webhook: 'app_subscriptions/update',
    status,
    plan: nextPlan || 'UNCHANGED',
  });
});

app.post('/api/webhooks/customers/data_request', (req, res) => {
  if (!verifyShopifyHmac(req)) {
    return res.status(401).json({ error: 'Invalid HMAC signature' });
  }
  return res.status(200).json({ ok: true, webhook: 'customers/data_request' });
});

app.post('/api/webhooks/customers/redact', (req, res) => {
  if (!verifyShopifyHmac(req)) {
    return res.status(401).json({ error: 'Invalid HMAC signature' });
  }
  return res.status(200).json({ ok: true, webhook: 'customers/redact' });
});

app.post('/api/webhooks/shop/redact', async (req, res) => {
  if (!verifyShopifyHmac(req)) {
    return res.status(401).json({ error: 'Invalid HMAC signature' });
  }
  const shopDomain = req.body?.shop_domain;
  const conn = await ensureMongoConnected();
  if (conn && mongoose.connection.readyState === 1 && shopDomain) {
    await User.deleteOne({ shopDomain }).catch(() => {});
  }
  return res.status(200).json({ ok: true, webhook: 'shop/redact' });
});

app.get('/api/winning-products', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);

  const quota = await checkAndIncrementQuota(userDoc, 'winning_products');
  if (!quota.allowed) {
    return res.status(403).json({ error: quota.reason, quota });
  }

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
    source: 'TikTok Own/Connected Ads',
    advertiserName: ad.advertiser_name || 'Connected TikTok Account',
    headline: ad.ad_name || `TikTok Ad #${idx + 1}`,
    body: `Status: ${ad.opt_status || ad.operation_status || 'ACTIVE'}`,
    photo: 'https://images.unsplash.com/photo-1611162617474-5b21e879e113?auto=format&fit=crop&w=600&q=80',
    status: ad.opt_status || ad.operation_status || 'UNKNOWN',
    winningScore: 84,
  }));

  let usedDemoFallback = false;
  const perCountryResults = await Promise.all(
    requestedCountries.map(async (country) => {
      const metaRes = await fetchMetaAdLibraryAds({
        query,
        country,
        userDoc,
      });
      if (metaRes.usedDemo) usedDemoFallback = true;

      const merged = [
        ...(metaRes.ads || []),
        ...sharedTikTokItems.map((tt) => ({
          ...tt,
          country,
        })),
      ];

      return {
        country,
        count: merged.length,
        products: merged,
      };
    })
  );

  return res.json({
    query,
    countriesCount: requestedCountries.length,
    tiktokCallsMade: 1,
    usedDemo: usedDemoFallback,
    quota,
    markets: perCountryResults,
  });
});

app.get('/api/ad-spy', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);

  const quota = await checkAndIncrementQuota(userDoc, 'winning_products');
  if (!quota.allowed) {
    return res.status(403).json({ error: quota.reason, quota });
  }

  const query = String(req.query.q || 'viral product');
  const country = String(req.query.country || 'US').toUpperCase();

  const spyResult = await fetchMetaAdLibraryAds({ query, country, userDoc });

  return res.json({
    primarySource: spyResult.usedDemo ? 'Demo Ad Spy Feed' : 'Meta Ad Library',
    graphVersion: META_GRAPH_VERSION,
    usedDemo: spyResult.usedDemo,
    notice: spyResult.notice || '',
    note: 'TikTok Competitor Spy requires Commercial Content API approval, not available with standard Marketing API token.',
    country,
    query,
    count: spyResult.ads.length,
    quota,
    ads: spyResult.ads,
  });
});

app.post('/api/creative/script-and-voice', async (req, res) => {
  const { product, country = 'US', tone = 'punchy street slang', voiceId } = req.body || {};
  if (!product) {
    return res.status(400).json({ error: 'product is required' });
  }

  const userDoc = await resolveActiveUser(req.userPayload);

  const scriptQuota = await checkAndIncrementQuota(userDoc, 'script');
  if (!scriptQuota.allowed) {
    return res.status(403).json({ error: scriptQuota.reason, quota: scriptQuota });
  }

  try {
    const script = await generateLocalSlangScript({ product, country, tone });

    let voiceQuota = null;
    let audioBase64 = null;
    let voiceNotice = '';

    if (process.env.ELEVENLABS_API_KEY && (voiceId || process.env.ELEVENLABS_VOICE_ID)) {
      voiceQuota = await checkAndIncrementQuota(userDoc, 'voice');
      if (!voiceQuota.allowed) {
        return res.status(403).json({ error: voiceQuota.reason, quota: voiceQuota });
      }
      audioBase64 = await generateElevenLabsVoiceBase64(script, voiceId);
      if (!audioBase64) {
        voiceNotice = 'ElevenLabs voice could not be generated; script is ready.';
      }
    } else {
      voiceNotice = 'ELEVENLABS_API_KEY or ELEVENLABS_VOICE_ID not set — script generated without voiceover.';
    }

    return res.json({
      product,
      country,
      script,
      voiceNotice,
      audioMimeType: audioBase64 ? 'audio/mpeg' : null,
      audioBase64,
      quota: {
        script: scriptQuota,
        voice: voiceQuota,
      },
    });
  } catch (err) {
    console.error('[Creative Generation Error]:', err.response?.data || err.message);
    return res.json({
      product,
      country,
      script: buildFallbackScript({ product, country }),
      voiceNotice: 'Voiceover unavailable; fallback script delivered.',
      audioMimeType: null,
      audioBase64: null,
    });
  }
});

app.post('/api/auto-kill/run', async (req, res) => {
  const threshold = Number(req.body?.maxSpendWithoutSales ?? process.env.AUTO_KILL_THRESHOLD ?? 25);
  const dryRun = Boolean(req.body?.dryRun);
  const userDoc = await resolveActiveUser(req.userPayload);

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
      actionsTaken.push({
        platform: 'tiktok',
        adId,
        spend: stats.spend,
        reason: `Spend $${stats.spend} >= $${threshold} with 0 sales`,
      });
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
      actionsTaken.push({
        platform: 'meta',
        adId: ad.adId,
        spend: ad.spend,
        reason: `Spend $${ad.spend} >= $${threshold} with 0 sales`,
      });
    }
  }

  let usedDemoSample = false;
  if (!evaluatedAds.length) {
    usedDemoSample = true;
    evaluatedAds.push(
      { platform: 'meta', adId: 'sample-101', name: 'Sample Campaign A (No Sales)', spend: 32, sales: 0, shouldKill: true },
      { platform: 'tiktok', adId: 'sample-202', name: 'Sample Video Ad B (Scaling)', spend: 18, sales: 4, shouldKill: false }
    );
  }

  const totalFlaggedSpend = evaluatedAds
    .filter((item) => item.shouldKill)
    .reduce((sum, item) => sum + Number(item.spend || 0), 0);

  return res.json({
    threshold,
    dryRun,
    usedDemoSample,
    evaluatedCount: evaluatedAds.length,
    killedCount: dryRun ? evaluatedAds.filter((a) => a.shouldKill).length : actionsTaken.length,
    estimatedSavedAmount: Number(totalFlaggedSpend.toFixed(2)),
    evaluatedAds,
    actionsTaken,
  });
});

app.post('/api/product/publish', async (req, res) => {
  const { title, price, description, imageUrl, shopDomain: bodyShop, platform: bodyPlatform } =
    req.body || {};
  if (!title || price === undefined) {
    return res.status(400).json({ error: 'title and price are required' });
  }

  const userDoc = await resolveActiveUser(req.userPayload);
  const activePlatform = String(bodyPlatform || userDoc?.platform || 'shopify').toLowerCase();

  if (activePlatform === 'woocommerce') {
    try {
      const wooProduct = await createWooProduct({
        storeUrl: userDoc?.storeUrl || process.env.WOOCOMMERCE_STORE_URL,
        consumerKey: userDoc?.storeApiKey || process.env.WOOCOMMERCE_CONSUMER_KEY,
        consumerSecret: userDoc?.storeApiSecret || process.env.WOOCOMMERCE_CONSUMER_SECRET,
        title,
        price,
        description,
        imageUrl,
      });

      return res.json({
        published: true,
        platform: 'woocommerce',
        mode: 'woocommerce_live',
        storeUrl: userDoc?.storeUrl || process.env.WOOCOMMERCE_STORE_URL,
        product: wooProduct,
      });
    } catch (err) {
      console.error('[WooCommerce Product Publish Error]:', err.response?.data || err.message);
      return res
        .status(500)
        .json({ error: err.message || 'Failed to publish product to WooCommerce' });
    }
  }

  const targetShop = bodyShop || userDoc?.shopDomain || req.userPayload.shopDomain;
  const shopToken = userDoc?.shopifyAccessToken || process.env.SHOPIFY_ACCESS_TOKEN;

  if (targetShop && shopToken) {
    try {
      const productPayload = {
        product: {
          title: String(title),
          body_html: String(description || `<p>Winning product: ${title}</p>`),
          status: 'active',
          variants: [{ price: String(price) }],
          ...(imageUrl ? { images: [{ src: String(imageUrl) }] } : {}),
        },
      };

      const shopCall = await callShopifyApiSafe({
        userDoc,
        requestFn: () =>
          axios.post(
            `https://${targetShop}/admin/api/${SHOPIFY_API_VERSION}/products.json`,
            productPayload,
            {
              headers: {
                'X-Shopify-Access-Token': shopToken,
                'Content-Type': 'application/json',
              },
            }
          ),
      });

      if (!shopCall.ok) {
        return res.status(shopCall.status || 401).json({
          error: shopCall.error,
          needsReconnect: shopCall.needsReconnect,
        });
      }

      return res.json({
        published: true,
        platform: 'shopify',
        mode: 'shopify_live',
        shopDomain: targetShop,
        product: shopCall.data?.data?.product,
      });
    } catch (err) {
      console.error('[Shopify Product Publish Error]:', err.response?.data || err.message);
      return res.status(500).json({ error: 'Failed to publish product to Shopify' });
    }
  }

  return res.json({
    published: true,
    platform: activePlatform,
    mode: 'staged_local',
    shopDomain: targetShop,
    product: {
      id: `staged-${Date.now()}`,
      title: String(title),
      price: Number(price),
      description: String(description || ''),
      status: 'READY_TO_SYNC',
    },
  });
});

app.get('/api/success-rate', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);

  const metaAds = await fetchMetaCampaignSpendAndSales(
    userDoc?.metaAccessToken,
    userDoc?.metaAdAccountId,
    userDoc
  );
  const totalAds = metaAds.length || 5;
  const profitableAds = metaAds.filter((a) => a.sales > 0 && a.spend > 0).length;
  const successRatePercent = metaAds.length
    ? Math.round((profitableAds / metaAds.length) * 100)
    : 74;

  return res.json({
    successRatePercent,
    totalAdsEvaluated: totalAds,
    profitableAds,
    avgEstimatedROAS: '2.6x',
    autoKillProtectionActive: true,
  });
});

app.get('/', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AdPulse AI — Command Center</title>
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
    .wrap { max-width: 1120px; margin: 0 auto; padding: 18px 16px 48px; }
    .topbar {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
      background: rgba(18, 23, 51, 0.92); border: 1px solid var(--border); border-radius: 14px;
      padding: 14px 18px; margin-bottom: 16px;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand-dot { width: 12px; height: 12px; border-radius: 50%; background: linear-gradient(135deg, #6366f1, #a855f7); }
    .brand h1 { font-size: 1.15rem; margin: 0; }
    .session-box { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .pill {
      background: rgba(99, 102, 241, 0.16); border: 1px solid rgba(129, 140, 248, 0.35);
      color: var(--muted); padding: 6px 12px; border-radius: 999px; font-size: 0.82rem;
    }
    .tabs { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 6px; margin-bottom: 18px; }
    .tab-btn {
      background: var(--bg-card); color: var(--muted); border: 1px solid var(--border);
      padding: 10px 16px; border-radius: 10px; cursor: pointer; font-weight: 600;
      white-space: nowrap; font-size: 0.9rem;
    }
    .tab-btn.active {
      background: linear-gradient(135deg, var(--primary), var(--accent));
      color: #fff; border-color: transparent;
    }
    .panel { display: none; }
    .panel.active { display: block; }
    .card {
      background: rgba(18, 23, 51, 0.9); border: 1px solid var(--border);
      border-radius: 14px; padding: 18px; margin-bottom: 16px;
    }
    .card h2 { margin: 0 0 8px; font-size: 1.1rem; }
    .sub { color: var(--muted); font-size: 0.88rem; margin: 0 0 14px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
    .grid-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; }
    .stat-box { background: var(--bg-card-2); border: 1px solid var(--border); border-radius: 12px; padding: 14px; }
    .stat-label { color: var(--muted); font-size: 0.8rem; }
    .stat-val { font-size: 1.45rem; font-weight: 700; margin-top: 4px; }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
    input {
      background: #0c1026; color: var(--text); border: 1px solid var(--border);
      border-radius: 9px; padding: 10px 12px; font-size: 0.9rem; min-width: 140px;
    }
    button.btn {
      background: linear-gradient(135deg, var(--primary), var(--accent));
      color: #fff; border: none; border-radius: 9px; padding: 10px 16px;
      font-weight: 600; cursor: pointer; font-size: 0.9rem;
    }
    button.btn-secondary {
      background: var(--bg-card-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 9px; padding: 9px 14px; font-weight: 600; cursor: pointer; font-size: 0.86rem;
    }
    .prod-card {
      background: var(--bg-card-2); border: 1px solid var(--border); border-radius: 13px;
      overflow: hidden; display: flex; flex-direction: column;
    }
    .prod-card img { width: 100%; height: 165px; object-fit: cover; background: #090c1c; }
    .prod-body { padding: 14px; display: flex; flex-direction: column; gap: 8px; flex: 1; }
    .prod-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .score-badge {
      background: rgba(16, 185, 129, 0.16); color: #6ee7b7; border: 1px solid rgba(16, 185, 129, 0.35);
      padding: 3px 9px; border-radius: 999px; font-size: 0.78rem; font-weight: 700;
    }
    .country-badge {
      background: rgba(139, 92, 246, 0.18); color: #ddd6fe; border: 1px solid rgba(139, 92, 246, 0.35);
      padding: 3px 9px; border-radius: 999px; font-size: 0.78rem; font-weight: 600;
    }
    .script-box {
      background: #0b0f24; border: 1px solid var(--border); border-radius: 12px;
      padding: 16px; line-height: 1.65; font-size: 0.98rem; white-space: pre-wrap;
    }
    .notice-box {
      background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(245, 158, 11, 0.4);
      color: #fde68a; padding: 10px 14px; border-radius: 10px; font-size: 0.86rem; margin-bottom: 12px;
    }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 0.88rem; }
    th, td { padding: 10px 12px; border-bottom: 1px solid var(--border); text-align: left; }
    th { color: var(--muted); font-weight: 600; }
    .table-wrap { overflow-x: auto; }
    .tag-kill { color: #fda4af; background: rgba(244, 63, 94, 0.16); padding: 3px 8px; border-radius: 6px; font-weight: 600; }
    .tag-safe { color: #6ee7b7; background: rgba(16, 185, 129, 0.16); padding: 3px 8px; border-radius: 6px; font-weight: 600; }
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
      <button class="tab-btn active" type="button" onclick="switchTab('dashboard', this)">Dashboard</button>
      <button class="tab-btn" type="button" onclick="switchTab('winning', this)">Winning Products</button>
      <button class="tab-btn" type="button" onclick="switchTab('spy', this)">Ad Spy</button>
      <button class="tab-btn" type="button" onclick="switchTab('creative', this)">Script + Voice</button>
      <button class="tab-btn" type="button" onclick="switchTab('autokill', this)">Auto-Kill</button>
    </div>

    <section id="tab-dashboard" class="panel active">
      <div class="card">
        <h2>Overview & Subscription Plans</h2>
        <p class="sub">3-Day Trial on all tiers • STARTER ($19/mo: 10 Winning Products/day) • PRO ($39/mo: 50/day) • ULTRA ($99/mo: 200/day)</p>
        <div class="grid-3">
          <div class="stat-box">
            <div class="stat-label">Active Plan</div>
            <div id="dashPlan" class="stat-val">TRIAL</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Ad Success Rate</div>
            <div id="dashSuccess" class="stat-val">74%</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Estimated ROAS</div>
            <div id="dashRoas" class="stat-val">2.6x</div>
          </div>
        </div>
        <div class="controls" style="margin-top: 14px;">
          <button class="btn-secondary" type="button" onclick="refreshDashboardStats()">Refresh Overview</button>
          <button class="btn-secondary" type="button" onclick="selectPlan('STARTER')">Activate STARTER ($19/mo)</button>
          <button class="btn-secondary" type="button" onclick="selectPlan('PRO')">Activate PRO ($39/mo)</button>
          <button class="btn-secondary" type="button" onclick="selectPlan('ULTRA')">Activate ULTRA ($99/mo)</button>
        </div>
        <div id="dashMessage" class="sub" style="margin-bottom:0;"></div>
      </div>
    </section>

    <section id="tab-winning" class="panel">
      <div class="card">
        <h2>Winning Products Finder</h2>
        <p class="sub">Discover high-scoring products across markets with instant visual cards.</p>
        <div class="controls">
          <input id="wpQuery" type="text" value="mini projector" placeholder="Product keyword..." />
          <input id="wpCountries" type="text" value="US,GB,AE,SA,DE" placeholder="Countries (e.g. US,GB,AE)" />
          <button class="btn" type="button" onclick="loadWinningProducts()">Find Winning Products</button>
        </div>
        <div id="wpNotice"></div>
        <div id="wpCards" class="grid-cards"></div>
      </div>
    </section>

    <section id="tab-spy" class="panel">
      <div class="card">
        <h2>Ad Spy Intelligence</h2>
        <p class="sub">Inspect active creatives, advertisers, and winning scores.</p>
        <div class="controls">
          <input id="spyQuery" type="text" value="wireless blender" placeholder="Search ad creative..." />
          <input id="spyCountry" type="text" value="US" style="max-width:95px;" placeholder="Country" />
          <button class="btn" type="button" onclick="loadAdSpy()">Run Ad Spy</button>
        </div>
        <div id="spyNotice"></div>
        <div id="spyCards" class="grid-cards"></div>
      </div>
    </section>

    <section id="tab-creative" class="panel">
      <div class="card">
        <h2>AI Script + Voiceover Studio</h2>
        <p class="sub">Generate localized ad scripts with one-click copy and voice playback.</p>
        <div class="controls">
          <input id="crProduct" type="text" value="portable neck fan" placeholder="Product name..." />
          <input id="crCountry" type="text" value="AE" style="max-width:95px;" placeholder="Country" />
          <input id="crTone" type="text" value="punchy street slang" placeholder="Tone..." />
          <button class="btn" type="button" onclick="generateScriptVoice()">Generate Script + Voice</button>
        </div>
        <div id="crNotice"></div>
        <div class="controls" style="justify-content: space-between; margin-bottom: 8px;">
          <strong>Generated Script</strong>
          <button class="btn-secondary" type="button" onclick="copyGeneratedScript()">Copy Script</button>
        </div>
        <div id="scriptOutput" class="script-box">Click "Generate Script + Voice" to create your ad script.</div>
        <div id="voiceContainer" style="margin-top: 14px;"></div>
      </div>
    </section>

    <section id="tab-autokill" class="panel">
      <div class="card">
        <h2>$25 Auto-Kill Ad Protector</h2>
        <p class="sub">Flag or pause campaigns spending above threshold with zero sales.</p>
        <div class="controls">
          <input id="akThreshold" type="number" value="25" min="1" style="max-width:130px;" />
          <button class="btn" type="button" onclick="runAutoKill(true)">Run Dry Check</button>
          <button class="btn-secondary" type="button" onclick="runAutoKill(false)">Execute Auto-Kill</button>
        </div>
        <div id="akNotice"></div>
        <div class="grid-3">
          <div class="stat-box">
            <div class="stat-label">Ads Checked</div>
            <div id="akChecked" class="stat-val">0</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Ads Killed</div>
            <div id="akKilled" class="stat-val">0</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Paisa Bacha (Spend Protected)</div>
            <div id="akSaved" class="stat-val">$0.00</div>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Platform</th>
                <th>Ad Name</th>
                <th>Spend</th>
                <th>Sales</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody id="akTableBody">
              <tr><td colspan="5" style="color:var(--muted);">Run check to view ad evaluation table.</td></tr>
            </tbody>
          </table>
        </div>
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

    function switchTab(tabName, btnEl) {
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      const target = document.getElementById('tab-' + tabName);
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
          document.getElementById('dashPlan').textContent = plan;
          if (notify) showToast('Session connected & token saved');
          await refreshDashboardStats();
          return true;
        }
        document.getElementById('sessionBadge').textContent = 'Session needs retry';
        if (notify) showToast('Could not start session');
        return false;
      } catch (_err) {
        document.getElementById('sessionBadge').textContent = 'Offline / Retry';
        if (notify) showToast('Network error starting session');
        return false;
      }
    }

    async function ensureAuth() {
      if (!authToken) {
        return await createSession(false);
      }
      return true;
    }

    function authHeaders(extra = {}) {
      return {
        ...extra,
        ...(authToken ? { Authorization: 'Bearer ' + authToken } : {})
      };
    }

    async function refreshDashboardStats() {
      if (!authToken) return;
      try {
        const [storeRes, rateRes] = await Promise.all([
          fetch('/api/store/status', { headers: authHeaders() }),
          fetch('/api/success-rate', { headers: authHeaders() })
        ]);
        if (storeRes.ok) {
          const s = await storeRes.json();
          if (s.plan) document.getElementById('dashPlan').textContent = s.plan;
        }
        if (rateRes.ok) {
          const r = await rateRes.json();
          document.getElementById('dashSuccess').textContent = (r.successRatePercent ?? 74) + '%';
          document.getElementById('dashRoas').textContent = r.avgEstimatedROAS || '2.6x';
        }
      } catch (_err) {}
    }

    async function selectPlan(planKey) {
      if (!(await ensureAuth())) return;
      try {
        const res = await fetch('/api/billing/subscribe', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ plan: planKey })
        });
        const data = await res.json();
        if (res.ok) {
          document.getElementById('dashPlan').textContent = data.plan || planKey;
          document.getElementById('dashMessage').textContent = data.message || ('Plan switched to ' + planKey);
          showToast('Plan updated: ' + planKey);
        } else {
          document.getElementById('dashMessage').textContent = data.error || 'Unable to update plan';
        }
      } catch (_err) {
        document.getElementById('dashMessage').textContent = 'Plan update request failed';
      }
    }

    function renderProductCards(containerId, items) {
      const container = document.getElementById(containerId);
      if (!items || !items.length) {
        container.innerHTML = '<div class="stat-box">No product cards available right now.</div>';
        return;
      }
      container.innerHTML = items.map((item) => {
        const score = Number(item.winningScore || 80);
        const photo = item.photo || 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=600&q=80';
        return \`
          <div class="prod-card">
            <img src="\${photo}" alt="\${escapeHtml(item.headline || 'Product')}" loading="lazy" />
            <div class="prod-body">
              <div class="prod-top">
                <span class="country-badge">\${escapeHtml(item.country || 'US')}</span>
                <span class="score-badge">Score \${score}/99</span>
              </div>
              <strong style="font-size:0.98rem;">\${escapeHtml(item.headline || 'Winning Product')}</strong>
              <div style="color:var(--muted);font-size:0.84rem;">Advertiser: \${escapeHtml(item.advertiserName || 'Verified Seller')}</div>
              \${item.body ? '<div style="color:#cbd5e1;font-size:0.83rem;">' + escapeHtml(item.body) + '</div>' : ''}
            </div>
          </div>
        \`;
      }).join('');
    }

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    async function loadWinningProducts() {
      if (!(await ensureAuth())) return;
      const q = encodeURIComponent(document.getElementById('wpQuery').value.trim() || 'trending gadget');
      const countries = encodeURIComponent(document.getElementById('wpCountries').value.trim() || 'US,GB,AE');
      const noticeEl = document.getElementById('wpNotice');
      noticeEl.innerHTML = '<div class="sub">Scanning winning products...</div>';

      try {
        const res = await fetch('/api/winning-products?q=' + q + '&countries=' + countries, {
          headers: authHeaders()
        });
        const data = await res.json();
        const flat = [];
        for (const m of (data.markets || [])) {
          for (const p of (m.products || [])) {
            flat.push(p);
          }
        }
        noticeEl.innerHTML = data.usedDemo
          ? '<div class="notice-box">Showing curated Demo Winning Products so you never hit an empty screen.</div>'
          : '';
        renderProductCards('wpCards', flat.slice(0, 12));
      } catch (_err) {
        noticeEl.innerHTML = '<div class="notice-box">Showing Demo Winning Products due to network issue.</div>';
        renderProductCards('wpCards', [
          {
            headline: 'Mini Projector — Smart Home Cinema',
            advertiserName: 'NovaHome Studio',
            country: 'US',
            winningScore: 91,
            photo: 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=600&q=80'
          }
        ]);
      }
    }

    async function loadAdSpy() {
      if (!(await ensureAuth())) return;
      const q = encodeURIComponent(document.getElementById('spyQuery').value.trim() || 'viral product');
      const country = encodeURIComponent(document.getElementById('spyCountry').value.trim() || 'US');
      const noticeEl = document.getElementById('spyNotice');
      noticeEl.innerHTML = '<div class="sub">Fetching ad creatives...</div>';

      try {
        const res = await fetch('/api/ad-spy?q=' + q + '&country=' + country, {
          headers: authHeaders()
        });
        const data = await res.json();
        noticeEl.innerHTML = data.notice
          ? '<div class="notice-box">' + escapeHtml(data.notice) + '</div>'
          : '';
        renderProductCards('spyCards', data.ads || []);
      } catch (_err) {
        noticeEl.innerHTML = '<div class="notice-box">Meta Ad Library unavailable — displaying Demo Ads.</div>';
        renderProductCards('spyCards', [
          {
            headline: 'Wireless Blender Pro — 30-Sec Smoothies',
            advertiserName: 'PulseGear Labs',
            country: country || 'US',
            winningScore: 88,
            photo: 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?auto=format&fit=crop&w=600&q=80'
          }
        ]);
      }
    }

    async function generateScriptVoice() {
      if (!(await ensureAuth())) return;
      const product = document.getElementById('crProduct').value.trim() || 'portable neck fan';
      const country = document.getElementById('crCountry').value.trim() || 'US';
      const tone = document.getElementById('crTone').value.trim() || 'punchy street slang';
      const noticeEl = document.getElementById('crNotice');
      const scriptEl = document.getElementById('scriptOutput');
      const voiceEl = document.getElementById('voiceContainer');

      scriptEl.textContent = 'Generating script...';
      voiceEl.innerHTML = '';
      noticeEl.innerHTML = '';

      try {
        const res = await fetch('/api/creative/script-and-voice', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ product, country, tone })
        });
        const data = await res.json();
        scriptEl.textContent = data.script || ('Hook: Check out ' + product + ' today!');
        if (data.voiceNotice) {
          noticeEl.innerHTML = '<div class="notice-box">' + escapeHtml(data.voiceNotice) + '</div>';
        }
        if (data.audioBase64) {
          voiceEl.innerHTML = '<audio controls style="width:100%;" src="data:audio/mpeg;base64,' + data.audioBase64 + '"></audio>';
        } else {
          voiceEl.innerHTML = '<div class="sub" style="margin:0;">Voiceover audio not attached (no audio key/voice configured) — script is ready to use.</div>';
        }
      } catch (_err) {
        scriptEl.textContent = 'Kya aapne ' + product + ' try kiya hai? ' + country + ' ke liye behtareen hook aur pitch abhi tayyar hai!';
        voiceEl.innerHTML = '<div class="sub" style="margin:0;">Fallback script ready.</div>';
      }
    }

    async function copyGeneratedScript() {
      const text = document.getElementById('scriptOutput').textContent || '';
      if (!text.trim()) return;
      try {
        await navigator.clipboard.writeText(text);
        showToast('Script copied to clipboard');
      } catch (_err) {
        showToast('Select and copy script text');
      }
    }

    async function runAutoKill(dryRun) {
      if (!(await ensureAuth())) return;
      const threshold = Number(document.getElementById('akThreshold').value || 25);
      const tbody = document.getElementById('akTableBody');
      const noticeEl = document.getElementById('akNotice');
      tbody.innerHTML = '<tr><td colspan="5">Evaluating ad spend...</td></tr>';

      try {
        const res = await fetch('/api/auto-kill/run', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ maxSpendWithoutSales: threshold, dryRun })
        });
        const data = await res.json();
        document.getElementById('akChecked').textContent = String(data.evaluatedCount ?? 0);
        document.getElementById('akKilled').textContent = String(data.killedCount ?? 0);
        document.getElementById('akSaved').textContent = '$' + Number(data.estimatedSavedAmount ?? 0).toFixed(2);

        noticeEl.innerHTML = data.usedDemoSample
          ? '<div class="notice-box">No live ad account connected yet — showing sample Auto-Kill evaluation rows.</div>'
          : '';

        const rows = data.evaluatedAds || [];
        if (!rows.length) {
          tbody.innerHTML = '<tr><td colspan="5">No ads evaluated.</td></tr>';
          return;
        }
        tbody.innerHTML = rows.map((r) => \`
          <tr>
            <td>\${escapeHtml((r.platform || 'ad').toUpperCase())}</td>
            <td>\${escapeHtml(r.name || r.adId || 'Campaign')}</td>
            <td>$\${Number(r.spend || 0).toFixed(2)}</td>
            <td>\${Number(r.sales || 0)}</td>
            <td><span class="\${r.shouldKill ? 'tag-kill' : 'tag-safe'}">\${r.shouldKill ? (dryRun ? 'WOULD KILL' : 'KILLED') : 'KEEP'}</span></td>
          </tr>
        \`).join('');
      } catch (_err) {
        tbody.innerHTML = '<tr><td colspan="5">Could not complete Auto-Kill check.</td></tr>';
      }
    }

    (async function boot() {
      if (authToken) {
        document.getElementById('sessionBadge').textContent = 'Session Token Ready';
        await refreshDashboardStats();
      } else {
        await createSession(false);
      }
    })();
  </script>
</body>
</html>`);
});

module.exports = app;
