/**
 * AdPulse AI - Full Backend & Embedded Frontend Server (Node.js / Express)
 * Entry point: index.js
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
// STARTUP SECURITY & ENV WARNINGS
// ============================================================================
if (!process.env.JWT_SECRET) {
  console.warn('[WARN] JWT_SECRET missing, using fallback');
}
const JWT_SECRET = process.env.JWT_SECRET || 'adpulse-dev-secret-123';

const REQUIRED_ENV_VARS = [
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
  'CRON_SECRET',
];

for (const envKey of REQUIRED_ENV_VARS) {
  if (!process.env[envKey]) {
    console.warn(`[ENV WARNING] Missing environment variable: ${envKey}`);
  }
}

const PORT = process.env.PORT || 5000;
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
// MONGODB CONNECTION & SCHEMAS
// ============================================================================
if (process.env.MONGODB_URI) {
  mongoose
    .connect(process.env.MONGODB_URI)
    .then(() => console.log('[MongoDB] Connected successfully'))
    .catch((err) => console.error('[MongoDB] Connection error:', err.message));
}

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

// ============================================================================
// TOKEN REFRESH LOGGING HELPER
// ============================================================================
async function appendTokenRefreshLog(userDoc, tokenType, success) {
  const now = new Date();
  if (!userDoc || !process.env.MONGODB_URI || !userDoc._id) {
    return;
  }
  const update = {
    $set: { lastTokenRefreshAt: now },
    $push: {
      tokenRefreshLogs: {
        $each: [{ tokenType, refreshedAt: now, success: Boolean(success) }],
        $slice: -50,
      },
    },
  };
  await User.findByIdAndUpdate(userDoc._id, update, { new: true }).catch(() => {});
  userDoc.lastTokenRefreshAt = now;
  if (!Array.isArray(userDoc.tokenRefreshLogs)) userDoc.tokenRefreshLogs = [];
  userDoc.tokenRefreshLogs.push({ tokenType, refreshedAt: now, success: Boolean(success) });
}

// ============================================================================
// PLAN QUOTA CHECK & INCREMENT HELPER
// ============================================================================
async function checkAndIncrementQuota(userDoc, type) {
  const planKey = userDoc?.plan && PLANS[userDoc.plan] ? userDoc.plan : 'TRIAL';
  const planLimits = PLANS[planKey].limits;
  const today = new Date().toISOString().slice(0, 10);

  const currentUsage = {
    scriptsUsed: userDoc?.usage?.scriptsUsed || 0,
    voicesUsed: userDoc?.usage?.voicesUsed || 0,
    winningProductsToday:
      userDoc?.usage?.lastWinningProductsDate === today
        ? userDoc?.usage?.winningProductsToday || 0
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

  if (userDoc && process.env.MONGODB_URI && userDoc._id) {
    userDoc.usage = currentUsage;
    await userDoc.save().catch(() => {});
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
// AUTH MIDDLEWARE (APPLIED TO ALL /api ROUTES EXCEPT PUBLIC HEALTH/AUTH/CALLBACK/WEBHOOKS/CRON)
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

// ============================================================================
// SHOPIFY HMAC VERIFICATION, BILLING & 401 AUTO-HEAL HELPERS
// ============================================================================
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
    if (userDoc && userDoc.shopifyTokenInvalid && process.env.MONGODB_URI && userDoc._id) {
      await User.findByIdAndUpdate(userDoc._id, { $set: { shopifyTokenInvalid: false } }).catch(
        () => {}
      );
      userDoc.shopifyTokenInvalid = false;
    }
    return { ok: true, data };
  } catch (err) {
    const status = err?.response?.status;
    if (status === 401) {
      console.error('[Shopify 401 Error]: Shopify token invalid, please reconnect store');
      if (userDoc && process.env.MONGODB_URI && userDoc._id) {
        await User.findByIdAndUpdate(userDoc._id, { $set: { shopifyTokenInvalid: true } }).catch(
          () => {}
        );
        userDoc.shopifyTokenInvalid = true;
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

// ============================================================================
// WOOCOMMERCE PRODUCT PUBLISHER HELPER
// ============================================================================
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
// TIKTOK & META TOKEN REFRESH HELPERS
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
  if (!process.env.MONGODB_URI) {
    return;
  }

  const updateFields = {
    tiktokAccessToken: accessToken,
    ...(refreshToken ? { tiktokRefreshToken: refreshToken } : {}),
    ...(expiresAt ? { tiktokTokenExpiresAt: expiresAt } : {}),
    ...(refreshedAt ? { lastTokenRefreshAt: refreshedAt } : {}),
  };

  if (userDoc && userDoc._id) {
    await User.findByIdAndUpdate(
      userDoc._id,
      {
        $set: updateFields,
        $push: {
          tokenRefreshLogs: {
            $each: [{ tokenType: 'tiktok', refreshedAt: refreshedAt || new Date(), success: true }],
            $slice: -50,
          },
        },
      },
      { new: true }
    );
    userDoc.tiktokAccessToken = accessToken;
    if (refreshToken) userDoc.tiktokRefreshToken = refreshToken;
    if (expiresAt) userDoc.tiktokTokenExpiresAt = expiresAt;
    if (refreshedAt) userDoc.lastTokenRefreshAt = refreshedAt;
    return;
  }

  if (shopDomain) {
    const existingByShop = await User.findOne({ shopDomain });
    if (existingByShop) {
      await User.findByIdAndUpdate(
        existingByShop._id,
        {
          $set: updateFields,
          $push: {
            tokenRefreshLogs: {
              $each: [
                { tokenType: 'tiktok', refreshedAt: refreshedAt || new Date(), success: true },
              ],
              $slice: -50,
            },
          },
        },
        { new: true }
      );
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

      if (userDoc && process.env.MONGODB_URI && userDoc._id) {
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
        userDoc.metaAccessToken = newAccessToken;
        userDoc.metaTokenExpiresAt = expiresAtDate;
        userDoc.lastTokenRefreshAt = refreshedAtDate;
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
    return [];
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
    return rows.map((item, idx) => {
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
        adLink: item.ad_snapshot_url || '',
        winningScore: score,
      };
    });
  } catch (err) {
    console.error(`[Meta Ad Library Error - ${country}]:`, err.response?.data || err.message);
    return [];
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

async function generateLocalSlangScript({ product, country = 'US', tone = 'punchy street slang' }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return `[${country} Local Slang - 20s] Stop scrolling! If you sell or use ${product}, this changes everything in 20 seconds. Grab it now before stock runs out!`;
  }

  const prompt = `Write a 20-second viral video ad script for the product "${product}" tailored to ${country} using authentic local street slang and ${tone}. Keep it punchy, spoken-word ready, under 65 words.`;

  const response = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
    {
      contents: [{ parts: [{ text: prompt }] }],
    }
  );

  return (
    response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
    `[${country} Script] Check out ${product} today!`
  );
}

async function generateElevenLabsVoiceBase64(text, voiceId) {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  const targetVoice = voiceId || process.env.ELEVENLABS_VOICE_ID;
  if (!apiKey || !targetVoice) {
    return null;
  }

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
}
// ============================================================================
// ROUTES: HEALTH, SESSION AUTH, EXTERNAL CRON, TOKENS, STORE, BILLING & WEBHOOKS
// ============================================================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'AdPulse AI Backend',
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
    const users = process.env.MONGODB_URI ? await User.find({}).limit(50) : [];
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
  let user = null;

  if (process.env.MONGODB_URI) {
    const query = shopDomain ? { shopDomain } : email ? { email } : {};
    user = Object.keys(query).length ? await User.findOne(query) : await User.findOne({});
    if (!user) {
      user = await User.create({
        shopDomain: shopDomain || process.env.DEFAULT_SHOP_DOMAIN || 'demo-store.myshopify.com',
        email: email || 'owner@adpulse.ai',
        tiktokAccessToken: process.env.TIKTOK_ACCESS_TOKEN,
        tiktokRefreshToken: process.env.TIKTOK_REFRESH_TOKEN,
        tiktokAdvertiserId: process.env.TIKTOK_ADVERTISER_ID,
        metaAccessToken: process.env.META_ACCESS_TOKEN,
        metaAdAccountId: process.env.META_AD_ACCOUNT_ID,
      });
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
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }
  if (!userDoc && process.env.MONGODB_URI && req.userPayload.shopDomain) {
    userDoc = await User.findOne({ shopDomain: req.userPayload.shopDomain });
  }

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

  let savedUser = null;
  if (process.env.MONGODB_URI) {
    savedUser = await User.findOneAndUpdate(
      { shopDomain: targetShop },
      { $set: updates, $setOnInsert: { shopDomain: targetShop } },
      { upsert: true, new: true }
    );
  }

  return res.json({
    connected: true,
    shopDomain: targetShop,
    user: savedUser || updates,
  });
});

app.get('/api/store/status', async (req, res) => {
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }
  if (!userDoc && process.env.MONGODB_URI && req.userPayload.shopDomain) {
    userDoc = await User.findOne({ shopDomain: req.userPayload.shopDomain });
  }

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
    if (process.env.MONGODB_URI && accessToken) {
      await User.findOneAndUpdate(
        { shopDomain: shop },
        {
          $set: {
            shopDomain: shop,
            shopifyAccessToken: accessToken,
            shopifyTokenInvalid: false,
          },
        },
        { upsert: true, new: true }
      );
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

  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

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
      if (userDoc && process.env.MONGODB_URI) {
        userDoc.shopifySubscriptionId = subResult?.appSubscription?.id || userDoc.shopifySubscriptionId;
        await userDoc.save();
      }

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

  if (userDoc && process.env.MONGODB_URI) {
    userDoc.plan = plan;
    await userDoc.save();
  }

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

  if (nextPlan && process.env.MONGODB_URI) {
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
  if (process.env.MONGODB_URI && shopDomain) {
    await User.deleteOne({ shopDomain }).catch(() => {});
  }
  return res.status(200).json({ ok: true, webhook: 'shop/redact' });
});

// ============================================================================
// WINNING PRODUCTS FINDER (/api/winning-products) & AD SPY (/api/ad-spy)
// ============================================================================
app.get('/api/winning-products', async (req, res) => {
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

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
    adName: ad.ad_name || `TikTok Ad #${idx + 1}`,
    status: ad.opt_status || ad.operation_status || 'UNKNOWN',
    winningScore: 82,
  }));

  const perCountryResults = await Promise.all(
    requestedCountries.map(async (country) => {
      const metaProducts = await fetchMetaAdLibraryAds({
        query,
        country,
        userDoc,
      });

      const merged = [
        ...metaProducts,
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
    quota,
    markets: perCountryResults,
  });
});

app.get('/api/ad-spy', async (req, res) => {
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

  const quota = await checkAndIncrementQuota(userDoc, 'winning_products');
  if (!quota.allowed) {
    return res.status(403).json({ error: quota.reason, quota });
  }

  const query = String(req.query.q || 'viral product');
  const country = String(req.query.country || 'US').toUpperCase();

  const ads = await fetchMetaAdLibraryAds({ query, country, userDoc });

  return res.json({
    primarySource: 'Meta Ad Library',
    graphVersion: META_GRAPH_VERSION,
    note: 'TikTok Competitor Spy requires Commercial Content API approval, not available with standard Marketing API token.',
    country,
    query,
    count: ads.length,
    quota,
    ads,
  });
});

app.post('/api/creative/script-and-voice', async (req, res) => {
  const { product, country = 'US', tone = 'punchy street slang', voiceId } = req.body || {};
  if (!product) {
    return res.status(400).json({ error: 'product is required' });
  }

  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

  const scriptQuota = await checkAndIncrementQuota(userDoc, 'script');
  if (!scriptQuota.allowed) {
    return res.status(403).json({ error: scriptQuota.reason, quota: scriptQuota });
  }

  try {
    const script = await generateLocalSlangScript({ product, country, tone });

    let voiceQuota = null;
    let audioBase64 = null;
    if (process.env.ELEVENLABS_API_KEY && (voiceId || process.env.ELEVENLABS_VOICE_ID)) {
      voiceQuota = await checkAndIncrementQuota(userDoc, 'voice');
      if (!voiceQuota.allowed) {
        return res.status(403).json({ error: voiceQuota.reason, quota: voiceQuota });
      }
      audioBase64 = await generateElevenLabsVoiceBase64(script, voiceId);
    }

    return res.json({
      product,
      country,
      script,
      audioMimeType: audioBase64 ? 'audio/mpeg' : null,
      audioBase64,
      quota: {
        script: scriptQuota,
        voice: voiceQuota,
      },
    });
  } catch (err) {
    console.error('[Creative Generation Error]:', err.response?.data || err.message);
    return res.status(500).json({ error: 'Failed to generate script or voiceover' });
  }
});
/**
 * AdPulse AI - Full Backend & Embedded Frontend Server (Node.js / Express)
 * Entry point: index.js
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
// STARTUP SECURITY & ENV WARNINGS
// ============================================================================
if (!process.env.JWT_SECRET) {
  console.warn('[WARN] JWT_SECRET missing, using fallback');
}
const JWT_SECRET = process.env.JWT_SECRET || 'adpulse-dev-secret-123';

const REQUIRED_ENV_VARS = [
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
  'CRON_SECRET',
];

for (const envKey of REQUIRED_ENV_VARS) {
  if (!process.env[envKey]) {
    console.warn(`[ENV WARNING] Missing environment variable: ${envKey}`);
  }
}

const PORT = process.env.PORT || 5000;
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
// MONGODB CONNECTION & SCHEMAS
// ============================================================================
if (process.env.MONGODB_URI) {
  mongoose
    .connect(process.env.MONGODB_URI)
    .then(() => console.log('[MongoDB] Connected successfully'))
    .catch((err) => console.error('[MongoDB] Connection error:', err.message));
}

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

// ============================================================================
// TOKEN REFRESH LOGGING HELPER
// ============================================================================
async function appendTokenRefreshLog(userDoc, tokenType, success) {
  const now = new Date();
  if (!userDoc || !process.env.MONGODB_URI || !userDoc._id) {
    return;
  }
  const update = {
    $set: { lastTokenRefreshAt: now },
    $push: {
      tokenRefreshLogs: {
        $each: [{ tokenType, refreshedAt: now, success: Boolean(success) }],
        $slice: -50,
      },
    },
  };
  await User.findByIdAndUpdate(userDoc._id, update, { new: true }).catch(() => {});
  userDoc.lastTokenRefreshAt = now;
  if (!Array.isArray(userDoc.tokenRefreshLogs)) userDoc.tokenRefreshLogs = [];
  userDoc.tokenRefreshLogs.push({ tokenType, refreshedAt: now, success: Boolean(success) });
}

// ============================================================================
// PLAN QUOTA CHECK & INCREMENT HELPER
// ============================================================================
async function checkAndIncrementQuota(userDoc, type) {
  const planKey = userDoc?.plan && PLANS[userDoc.plan] ? userDoc.plan : 'TRIAL';
  const planLimits = PLANS[planKey].limits;
  const today = new Date().toISOString().slice(0, 10);

  const currentUsage = {
    scriptsUsed: userDoc?.usage?.scriptsUsed || 0,
    voicesUsed: userDoc?.usage?.voicesUsed || 0,
    winningProductsToday:
      userDoc?.usage?.lastWinningProductsDate === today
        ? userDoc?.usage?.winningProductsToday || 0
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

  if (userDoc && process.env.MONGODB_URI && userDoc._id) {
    userDoc.usage = currentUsage;
    await userDoc.save().catch(() => {});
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
// AUTH MIDDLEWARE (APPLIED TO ALL /api ROUTES EXCEPT PUBLIC HEALTH/AUTH/CALLBACK/WEBHOOKS/CRON)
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

// ============================================================================
// SHOPIFY HMAC VERIFICATION, BILLING & 401 AUTO-HEAL HELPERS
// ============================================================================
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
    if (userDoc && userDoc.shopifyTokenInvalid && process.env.MONGODB_URI && userDoc._id) {
      await User.findByIdAndUpdate(userDoc._id, { $set: { shopifyTokenInvalid: false } }).catch(
        () => {}
      );
      userDoc.shopifyTokenInvalid = false;
    }
    return { ok: true, data };
  } catch (err) {
    const status = err?.response?.status;
    if (status === 401) {
      console.error('[Shopify 401 Error]: Shopify token invalid, please reconnect store');
      if (userDoc && process.env.MONGODB_URI && userDoc._id) {
        await User.findByIdAndUpdate(userDoc._id, { $set: { shopifyTokenInvalid: true } }).catch(
          () => {}
        );
        userDoc.shopifyTokenInvalid = true;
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

// ============================================================================
// WOOCOMMERCE PRODUCT PUBLISHER HELPER
// ============================================================================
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
// TIKTOK & META TOKEN REFRESH HELPERS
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
  if (!process.env.MONGODB_URI) {
    return;
  }

  const updateFields = {
    tiktokAccessToken: accessToken,
    ...(refreshToken ? { tiktokRefreshToken: refreshToken } : {}),
    ...(expiresAt ? { tiktokTokenExpiresAt: expiresAt } : {}),
    ...(refreshedAt ? { lastTokenRefreshAt: refreshedAt } : {}),
  };

  if (userDoc && userDoc._id) {
    await User.findByIdAndUpdate(
      userDoc._id,
      {
        $set: updateFields,
        $push: {
          tokenRefreshLogs: {
            $each: [{ tokenType: 'tiktok', refreshedAt: refreshedAt || new Date(), success: true }],
            $slice: -50,
          },
        },
      },
      { new: true }
    );
    userDoc.tiktokAccessToken = accessToken;
    if (refreshToken) userDoc.tiktokRefreshToken = refreshToken;
    if (expiresAt) userDoc.tiktokTokenExpiresAt = expiresAt;
    if (refreshedAt) userDoc.lastTokenRefreshAt = refreshedAt;
    return;
  }

  if (shopDomain) {
    const existingByShop = await User.findOne({ shopDomain });
    if (existingByShop) {
      await User.findByIdAndUpdate(
        existingByShop._id,
        {
          $set: updateFields,
          $push: {
            tokenRefreshLogs: {
              $each: [
                { tokenType: 'tiktok', refreshedAt: refreshedAt || new Date(), success: true },
              ],
              $slice: -50,
            },
          },
        },
        { new: true }
      );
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

      if (userDoc && process.env.MONGODB_URI && userDoc._id) {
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
        userDoc.metaAccessToken = newAccessToken;
        userDoc.metaTokenExpiresAt = expiresAtDate;
        userDoc.lastTokenRefreshAt = refreshedAtDate;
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
    return [];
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
    return rows.map((item, idx) => {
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
        adLink: item.ad_snapshot_url || '',
        winningScore: score,
      };
    });
  } catch (err) {
    console.error(`[Meta Ad Library Error - ${country}]:`, err.response?.data || err.message);
    return [];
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

async function generateLocalSlangScript({ product, country = 'US', tone = 'punchy street slang' }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return `[${country} Local Slang - 20s] Stop scrolling! If you sell or use ${product}, this changes everything in 20 seconds. Grab it now before stock runs out!`;
  }

  const prompt = `Write a 20-second viral video ad script for the product "${product}" tailored to ${country} using authentic local street slang and ${tone}. Keep it punchy, spoken-word ready, under 65 words.`;

  const response = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
    {
      contents: [{ parts: [{ text: prompt }] }],
    }
  );

  return (
    response.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
    `[${country} Script] Check out ${product} today!`
  );
}

async function generateElevenLabsVoiceBase64(text, voiceId) {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  const targetVoice = voiceId || process.env.ELEVENLABS_VOICE_ID;
  if (!apiKey || !targetVoice) {
    return null;
  }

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
}
// ============================================================================
// ROUTES: HEALTH, SESSION AUTH, EXTERNAL CRON, TOKENS, STORE, BILLING & WEBHOOKS
// ============================================================================
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'AdPulse AI Backend',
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
    const users = process.env.MONGODB_URI ? await User.find({}).limit(50) : [];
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
  let user = null;

  if (process.env.MONGODB_URI) {
    const query = shopDomain ? { shopDomain } : email ? { email } : {};
    user = Object.keys(query).length ? await User.findOne(query) : await User.findOne({});
    if (!user) {
      user = await User.create({
        shopDomain: shopDomain || process.env.DEFAULT_SHOP_DOMAIN || 'demo-store.myshopify.com',
        email: email || 'owner@adpulse.ai',
        tiktokAccessToken: process.env.TIKTOK_ACCESS_TOKEN,
        tiktokRefreshToken: process.env.TIKTOK_REFRESH_TOKEN,
        tiktokAdvertiserId: process.env.TIKTOK_ADVERTISER_ID,
        metaAccessToken: process.env.META_ACCESS_TOKEN,
        metaAdAccountId: process.env.META_AD_ACCOUNT_ID,
      });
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
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }
  if (!userDoc && process.env.MONGODB_URI && req.userPayload.shopDomain) {
    userDoc = await User.findOne({ shopDomain: req.userPayload.shopDomain });
  }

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

  let savedUser = null;
  if (process.env.MONGODB_URI) {
    savedUser = await User.findOneAndUpdate(
      { shopDomain: targetShop },
      { $set: updates, $setOnInsert: { shopDomain: targetShop } },
      { upsert: true, new: true }
    );
  }

  return res.json({
    connected: true,
    shopDomain: targetShop,
    user: savedUser || updates,
  });
});

app.get('/api/store/status', async (req, res) => {
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }
  if (!userDoc && process.env.MONGODB_URI && req.userPayload.shopDomain) {
    userDoc = await User.findOne({ shopDomain: req.userPayload.shopDomain });
  }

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
    if (process.env.MONGODB_URI && accessToken) {
      await User.findOneAndUpdate(
        { shopDomain: shop },
        {
          $set: {
            shopDomain: shop,
            shopifyAccessToken: accessToken,
            shopifyTokenInvalid: false,
          },
        },
        { upsert: true, new: true }
      );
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

  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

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
      if (userDoc && process.env.MONGODB_URI) {
        userDoc.shopifySubscriptionId = subResult?.appSubscription?.id || userDoc.shopifySubscriptionId;
        await userDoc.save();
      }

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

  if (userDoc && process.env.MONGODB_URI) {
    userDoc.plan = plan;
    await userDoc.save();
  }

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

  if (nextPlan && process.env.MONGODB_URI) {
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
  if (process.env.MONGODB_URI && shopDomain) {
    await User.deleteOne({ shopDomain }).catch(() => {});
  }
  return res.status(200).json({ ok: true, webhook: 'shop/redact' });
});

// ============================================================================
// WINNING PRODUCTS FINDER (/api/winning-products) & AD SPY (/api/ad-spy)
// ============================================================================
app.get('/api/winning-products', async (req, res) => {
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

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
    adName: ad.ad_name || `TikTok Ad #${idx + 1}`,
    status: ad.opt_status || ad.operation_status || 'UNKNOWN',
    winningScore: 82,
  }));

  const perCountryResults = await Promise.all(
    requestedCountries.map(async (country) => {
      const metaProducts = await fetchMetaAdLibraryAds({
        query,
        country,
        userDoc,
      });

      const merged = [
        ...metaProducts,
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
    quota,
    markets: perCountryResults,
  });
});

app.get('/api/ad-spy', async (req, res) => {
  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

  const quota = await checkAndIncrementQuota(userDoc, 'winning_products');
  if (!quota.allowed) {
    return res.status(403).json({ error: quota.reason, quota });
  }

  const query = String(req.query.q || 'viral product');
  const country = String(req.query.country || 'US').toUpperCase();

  const ads = await fetchMetaAdLibraryAds({ query, country, userDoc });

  return res.json({
    primarySource: 'Meta Ad Library',
    graphVersion: META_GRAPH_VERSION,
    note: 'TikTok Competitor Spy requires Commercial Content API approval, not available with standard Marketing API token.',
    country,
    query,
    count: ads.length,
    quota,
    ads,
  });
});

app.post('/api/creative/script-and-voice', async (req, res) => {
  const { product, country = 'US', tone = 'punchy street slang', voiceId } = req.body || {};
  if (!product) {
    return res.status(400).json({ error: 'product is required' });
  }

  let userDoc = null;
  if (process.env.MONGODB_URI && req.userPayload.userId !== 'local-dev-user') {
    userDoc = await User.findById(req.userPayload.userId);
  }

  const scriptQuota = await checkAndIncrementQuota(userDoc, 'script');
  if (!scriptQuota.allowed) {
    return res.status(403).json({ error: scriptQuota.reason, quota: scriptQuota });
  }

  try {
    const script = await generateLocalSlangScript({ product, country, tone });

    let voiceQuota = null;
    let audioBase64 = null;
    if (process.env.ELEVENLABS_API_KEY && (voiceId || process.env.ELEVENLABS_VOICE_ID)) {
      voiceQuota = await checkAndIncrementQuota(userDoc, 'voice');
      if (!voiceQuota.allowed) {
        return res.status(403).json({ error: voiceQuota.reason, quota: voiceQuota });
      }
      audioBase64 = await generateElevenLabsVoiceBase64(script, voiceId);
    }

    return res.json({
      product,
      country,
      script,
      audioMimeType: audioBase64 ? 'audio/mpeg' : null,
      audioBase64,
      quota: {
        script: scriptQuota,
        voice: voiceQuota,
      },
    });
  } catch (err) {
    console.error('[Creative Generation Error]:', err.response?.data || err.message);
    return res.status(500).json({ error: 'Failed to generate script or voiceover' });
  }
});
module.exports = app;
