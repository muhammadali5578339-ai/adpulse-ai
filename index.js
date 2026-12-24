// Total lines: 760
/**
 * AdPulse AI — Merged Backend (Single Express App + MongoDB + All 17 Features + Viral Empire)
 */

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const crypto = require('crypto');
require('dotenv').config();

const app = express();

app.use(cors({ origin: true, credentials: true }));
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

const JWT_SECRET = process.env.JWT_SECRET || 'adpulse-dev-secret-123';
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2025-01';
const META_GRAPH_VERSION = 'v21.0';
const TIKTOK_REFRESH_URL = 'https://business-api.tiktok.com/open_api/oauth2/refresh_token/';
const SYSTEM_TOKEN =
  process.env.META_SYSTEM_TOKEN ||
  process.env.META_AD_LIBRARY_TOKEN ||
  process.env.META_ACCESS_TOKEN ||
  '';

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
  importedProducts: [],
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
      .then((conn) => conn)
      .catch(() => {
        mongoConnectionPromise = null;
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
    tokenRefreshLogs: [{ tokenType: String, refreshedAt: Date, success: Boolean }],
    autoKillThreshold: { type: Number, default: 25 },
    plan: { type: String, enum: ['TRIAL', 'STARTER', 'PRO', 'ULTRA'], default: 'TRIAL' },
    trialEndsAt: { type: Date, default: () => new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) },
    usage: {
      scriptsUsed: { type: Number, default: 0 },
      voicesUsed: { type: Number, default: 0 },
      winningProductsToday: { type: Number, default: 0 },
      lastWinningProductsDate: { type: String, default: () => new Date().toISOString().slice(0, 10) },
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
  if (userDoc && userDoc !== memoryStore.user) Object.assign(userDoc, patch);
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
      { $set: { lastTokenRefreshAt: now }, $push: { tokenRefreshLogs: { $each: [entry], $slice: -50 } } },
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
  if (type === 'script') { limit = planLimits.scripts; used = currentUsage.scriptsUsed; }
  else if (type === 'voice') { limit = planLimits.voices; used = currentUsage.voicesUsed; }
  else if (type === 'winning_products') { limit = planLimits.winningProductsDaily; used = currentUsage.winningProductsToday; }
  else throw new Error(`Unknown quota type: ${type}`);

  if (used >= limit) {
    return { allowed: false, reason: `Plan limit reached for ${type} (${used}/${limit} on ${planKey})`, limit, used, plan: planKey };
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
    used: type === 'script' ? currentUsage.scriptsUsed : type === 'voice' ? currentUsage.voicesUsed : currentUsage.winningProductsToday,
    limit,
    plan: planKey,
  };
}

function extractBearerToken(req) {
  const authHeader = req && req.headers ? req.headers.authorization || '' : '';
  if (!authHeader) return '';
  const parts = String(authHeader).trim().split(/\s+/);
  if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
    return parts[1].trim();
  }
  return '';
}

function isTokenExpiredError(payload, statusCode) {
  if (statusCode === 401) return true;
  const err = payload && payload.error ? payload.error : null;
  if (!err) return false;
  if (Number(err.code) === 190 || Number(err.error_subcode) === 463 || Number(err.error_subcode) === 467) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('expired') || msg.includes('invalidated');
}

function getSearchTermsForCategory(category) {
  const map = {
    'Problem Solvers': 'problem solver, back pain, posture, pain relief, cleaning hack',
    'Impulse Gadgets': 'gadget, viral gadget, mini projector, magnetic, led',
    'Beauty & Health': 'beauty, skincare, makeup, health, massager, hair',
    'Home & Kitchen': 'kitchen, air fryer, blender, home, decor, cleaning',
    'Pet & Baby': 'pet, dog, cat, baby, kids',
    'Fitness & Car': 'fitness, gym, yoga, car, car mount, vacuum',
    'Fashion & Tech': 'jewelry, necklace, watch, fashion, phone, gadget, tech',
    'All Categories': 'gadget, viral product, trending',
  };
  return map[category] || 'gadget, viral product, trending';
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
    '/meta-ads',
    '/winning-products',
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

async function getValidTikTokToken(options = {}) {
  const { userDoc = null, fallbackToken = null } = options;
  return userDoc?.tiktokAccessToken || fallbackToken || process.env.TIKTOK_ACCESS_TOKEN || '';
}

async function getValidMetaToken(options = {}) {
  const { userDoc = null, fallbackToken = null } = options;
  return userDoc?.metaAccessToken || fallbackToken || process.env.META_ACCESS_TOKEN || '';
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

async function fetchTikTokAds(accessToken, advertiserId, userDoc = null) {
  const advId = advertiserId || userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const token = await getValidTikTokToken({ userDoc, fallbackToken: accessToken || process.env.TIKTOK_ACCESS_TOKEN });
  if (!token || !advId) return [];

  try {
    const response = await axios.get('https://business-api.tiktok.com/open_api/v1.3/ad/get/', {
      headers: { 'Access-Token': token },
      params: { advertiser_id: advId, page_size: 100 },
    });
    return response.data?.data?.list || [];
  } catch (err) {
    console.error('[TikTok /ad/get/ Error]:', err.response?.data || err.message);
    return [];
  }
}

async function fetchTikTokSpyAds({ query = 'winning product', country = 'US', userDoc = null }) {
  const advId = userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const token = await getValidTikTokToken({ userDoc, fallbackToken: userDoc?.tiktokAccessToken || process.env.TIKTOK_ACCESS_TOKEN });
  if (!token || !advId) {
    return {
      ads: [],
      errorBanner: 'TikTok Access Token or Advertiser ID missing',
      fixSuggestion:
        'Set TIKTOK_ACCESS_TOKEN, TIKTOK_REFRESH_TOKEN, and TIKTOK_ADVERTISER_ID (and Commercial Content API access for broad public spy).',
    };
  }

  try {
    const response = await axios.get('https://business-api.tiktok.com/open_api/v1.3/ad/get/', {
      headers: { 'Access-Token': token },
      params: { advertiser_id: advId, page_size: 50 },
    });
    const list = response.data?.data?.list || [];
    const qLower = String(query || '').toLowerCase();
    const filtered = qLower ? list.filter((a) => String(a.ad_name || '').toLowerCase().includes(qLower)) : list;
    const sourceList = filtered.length ? filtered : list;

    return {
      ads: sourceList.map((ad, idx) => ({
        id: `tt-spy-${ad.ad_id || idx}-${country}`,
        source: 'TikTok Ads Spy',
        country,
        advertiserName: ad.advertiser_name || `TikTok Advertiser ${advId}`,
        headline: ad.ad_name || `TikTok Ad #${idx + 1}`,
        body: `Status: ${ad.opt_status || ad.operation_status || 'ACTIVE'}`,
        adLink: ad.landing_page_url || 'https://ads.tiktok.com',
        winningScore: Math.min(98, 72 + ((idx * 5) % 25)),
      })),
      errorBanner: '',
      fixSuggestion: 'Note: Broad public TikTok Creative Center / Ad Library spy requires TikTok Commercial Content API approval.',
    };
  } catch (err) {
    return {
      ads: [],
      errorBanner: String(err.response?.data?.message || err.message || 'TikTok Ads Spy request failed'),
      fixSuggestion: 'Verify TIKTOK_ACCESS_TOKEN, TIKTOK_ADVERTISER_ID, and Commercial Content API permissions.',
    };
  }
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
    const response = await axios.get(`https://graph.facebook.com/${META_GRAPH_VERSION}/ads_archive`, {
      params: {
        access_token: token,
        ad_reached_countries: JSON.stringify([country]),
        search_terms: query,
        ad_active_status: 'ACTIVE',
        fields: ['id', 'page_name', 'ad_creative_bodies', 'ad_creative_link_titles', 'ad_snapshot_url', 'impressions', 'spend'].join(','),
        limit: 25,
      },
    });

    const rows = response.data?.data || [];
    return {
      ads: rows.map((item, idx) => {
        const impLower = Number(item.impressions?.lower_bound || 1000 * (idx + 1));
        const score = Math.min(99, Math.max(55, Math.round(60 + Math.log10(impLower + 10) * 8)));
        return {
          id: item.id,
          source: 'Meta Ad Library',
          country,
          advertiserName: item.page_name || 'Meta Advertiser',
          headline: item.ad_creative_link_titles?.[0] || item.ad_creative_bodies?.[0]?.slice(0, 80) || query,
          body: item.ad_creative_bodies?.[0] || '',
          adLink: item.ad_snapshot_url || `https://www.facebook.com/ads/library/?id=${item.id}`,
          winningScore: score,
        };
      }),
      errorBanner: '',
      fixSuggestion: '',
    };
  } catch (err) {
    return {
      ads: [],
      errorBanner: String(err.response?.data?.error?.message || err.response?.data?.message || err.message || 'Meta Ad Library request failed'),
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

function buildViralAlertsPayload(query = 'trending gadget', slot = '9 AM Viral Alert') {
  const hour = new Date().getHours();
  const activeSlot =
    slot ||
    (hour < 12 ? '9 AM Viral Alert' : hour < 18 ? '2 PM Still Viral' : '10 PM Profit Report');

  const items = [
    {
      id: 'va-1',
      slotLabel: activeSlot,
      title: `${query} Pro Edition`,
      hoursAgo: 2,
      competitorCount: 3,
      hoursLeft: 6,
      cost: 8.5,
      profit: 21.49,
      sellPrice: 29.99,
      profit100: 2149,
      photo: 'https://cdn.dummyjson.com/product-images/1/thumbnail.jpg',
      supplierLink: `https://cjdropshipping.com/search?q=${encodeURIComponent(query)}`,
      urgentMessage: 'Viral 2 hours ago! 3 people picked! Pick now or you will be late!',
      countdownText: 'Viral window closing in 6 hours',
      lossWarning: 'Without this app you will lose $500, app fee only $19',
    },
    {
      id: 'va-2',
      slotLabel: activeSlot,
      title: `Smart ${query} Mini`,
      hoursAgo: 4,
      competitorCount: 7,
      hoursLeft: 4,
      cost: 11.0,
      profit: 23.99,
      sellPrice: 34.99,
      profit100: 2399,
      photo: 'https://cdn.dummyjson.com/product-images/2/thumbnail.jpg',
      supplierLink: `https://www.aliexpress.com/wholesale?SearchText=${encodeURIComponent(query)}`,
      urgentMessage: 'Viral 4 hours ago! 7 people picked! Pick now or you will be late!',
      countdownText: 'Viral window closing in 4 hours',
      lossWarning: 'Without this app you will lose $500, app fee only $19',
    },
    {
      id: 'va-3',
      slotLabel: activeSlot,
      title: `Ultra ${query} Kit`,
      hoursAgo: 1,
      competitorCount: 2,
      hoursLeft: 9,
      cost: 7.0,
      profit: 17.99,
      sellPrice: 24.99,
      profit100: 1799,
      photo: 'https://cdn.dummyjson.com/product-images/3/thumbnail.jpg',
      supplierLink: `https://cjdropshipping.com/search?q=${encodeURIComponent(query + ' kit')}`,
      urgentMessage: 'Viral 1 hour ago! 2 people picked! Pick now or you will be late!',
      countdownText: 'Viral window closing in 9 hours',
      lossWarning: 'Without this app you will lose $500, app fee only $19',
    },
  ];

  return {
    schedule: ['9 AM Viral Alert', '2 PM Still Viral', '10 PM Profit Report'],
    cycleHours: 6,
    slot: activeSlot,
    lossWarning: 'Without this app you will lose $500, app fee only $19',
    alerts: items,
  };
}

app.get('/api/viral-alerts', (req, res) => {
  const q = String(req.query.q || 'trending gadget');
  const slot = String(req.query.slot || '9 AM Viral Alert');
  return res.json(buildViralAlertsPayload(q, slot));
});

app.post('/api/empire/import', (req, res) => {
  const { title, cost, profit, sellPrice, photo, supplierLink } = req.body || {};
  const cleanTitle = String(title || 'Viral Product').trim();
  const numCost = Math.max(0, Number(cost ?? 9));
  const numProfit = Math.max(0, Number(profit ?? 21));
  const finalSell = Number((sellPrice !== undefined ? Number(sellPrice) : numCost + numProfit).toFixed(2));
  const actualProfit = Number((finalSell - numCost).toFixed(2));
  const profit100 = Number((actualProfit * 100).toFixed(2));

  const imported = {
    id: `imp-${Date.now()}`,
    title: cleanTitle,
    cost: numCost,
    profit: actualProfit,
    sellPrice: finalSell,
    profit100,
    photo: photo || 'https://cdn.dummyjson.com/product-images/1/thumbnail.jpg',
    supplierLink: supplierLink || `https://cjdropshipping.com/search?q=${encodeURIComponent(cleanTitle)}`,
    descriptionEnglish: `${cleanTitle} — High-demand product built for fast daily fulfillment and strong repeat conversion.`,
    descriptionUrdu: `${cleanTitle} — تیز ڈلیوری اور بہترین روزانہ مانگ کے لیے زبردست پروڈکٹ۔`,
    lossWarning: 'Without this app you will lose $500, app fee only $19',
    importedAt: new Date().toISOString(),
  };

  memoryStore.importedProducts.unshift(imported);
  return res.json({
    ok: true,
    imported,
    calculator: {
      cost: numCost,
      sellPrice: finalSell,
      profitPerSale: actualProfit,
      profitFor100Sales: profit100,
    },
  });
});

app.get('/api/winning-products', async (req, res) => {
  const hasCountry = Boolean(req.query && req.query.country);
  const hasCategory = Boolean(req.query && req.query.category);

  if (hasCountry || hasCategory) {
    try {
      const token = extractBearerToken(req) || SYSTEM_TOKEN;
      if (!token) {
        return res.status(200).json({ products: [] });
      }

      const country = String((req.query && req.query.country) || 'US').trim().toUpperCase() || 'US';
      const category = String((req.query && req.query.category) || 'All Categories').trim() || 'All Categories';
      const searchTerms = getSearchTermsForCategory(category);

      const response = await axios.get(`https://graph.facebook.com/${META_GRAPH_VERSION}/ads_archive`, {
        params: {
          access_token: token,
          ad_reached_countries: JSON.stringify([country]),
          search_terms: searchTerms,
          ad_active_status: 'ACTIVE',
          limit: 20,
          fields: 'id,page_name,ad_creative_bodies,ad_creative_link_titles,ad_snapshot_url,ad_delivery_start_time',
        },
      });

      const rawList = Array.isArray(response.data?.data) ? response.data.data : [];
      const products = rawList
        .map((item, idx) => {
          const bodies = Array.isArray(item.ad_creative_bodies) ? item.ad_creative_bodies : [];
          const titles = Array.isArray(item.ad_creative_link_titles) ? item.ad_creative_link_titles : [];
          const headline = String(titles[0] || bodies[0] || item.page_name || 'Winning Product').slice(0, 120);
          let winningScore = 85;
          if (item.ad_delivery_start_time) {
            const parsed = Date.parse(item.ad_delivery_start_time);
            if (!Number.isNaN(parsed)) {
              const daysOld = (Date.now() - parsed) / (1000 * 60 * 60 * 24);
              if (daysOld >= 14) winningScore = 95;
            }
          }
          return {
            id: item.id || `win-live-${idx}`,
            title: headline,
            headline,
            advertiser: item.page_name || 'Meta Advertiser',
            advertiserName: item.page_name || 'Meta Advertiser',
            category,
            country,
            winningScore,
            price: '',
            photo: '',
            isDemo: false,
            adLink: item.ad_snapshot_url || 'https://www.facebook.com/ads/library/',
          };
        })
        .sort((a, b) => b.winningScore - a.winningScore)
        .slice(0, 8);

      return res.status(200).json({ products });
    } catch (err) {
      const payload = err && err.response ? err.response.data : null;
      const statusCode = err && err.response ? err.response.status : 0;
      if (isTokenExpiredError(payload, statusCode)) {
        return res.status(200).json({ products: [], error: 'TOKEN_EXPIRED' });
      }
      return res.status(200).json({
        products: [],
        error: 'META_API_ERROR',
        metaMessage: payload?.error?.message || err.message,
        metaCode: payload?.error?.code,
        metaSubcode: payload?.error?.error_subcode,
      });
    }
  }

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

  const tiktokRawAds = await fetchTikTokAds(userDoc?.tiktokAccessToken, userDoc?.tiktokAdvertiserId, userDoc);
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

      return { country, sourceUsed, metaError: metaRes.errorBanner || '', count: products.length, products };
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
    fetchTikTokSpyAds({ query, country, userDoc }),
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
function verifyShopifyHmac(req) {
  const secret = process.env.SHOPIFY_API_SECRET;
  const hmacHeader = req.get('X-Shopify-Hmac-Sha256') || req.query.hmac;
  if (!secret || !hmacHeader) return false;

  let digest;
  if (req.rawBody && Buffer.isBuffer(req.rawBody) && req.rawBody.length > 0 && req.get('X-Shopify-Hmac-Sha256')) {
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

async function refreshTikTokToken({ overrideRefreshToken = null, userDoc = null } = {}) {
  const clientKey = process.env.TIKTOK_CLIENT_KEY;
  const clientSecret = process.env.TIKTOK_CLIENT_SECRET;
  const refreshToken = overrideRefreshToken || userDoc?.tiktokRefreshToken || process.env.TIKTOK_REFRESH_TOKEN;
  if (!clientKey || !clientSecret || !refreshToken) {
    await appendTokenRefreshLog(userDoc, 'tiktok', false);
    throw new Error('Missing TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, or TIKTOK_REFRESH_TOKEN');
  }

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
  const expiresAtDate = new Date(Date.now() + Number(payload.expires_in || 86400) * 1000);
  const refreshedAtDate = new Date();

  if (!newAccessToken) {
    await appendTokenRefreshLog(userDoc, 'tiktok', false);
    throw new Error('TikTok refresh response missing access_token');
  }

  process.env.TIKTOK_ACCESS_TOKEN = newAccessToken;
  process.env.TIKTOK_REFRESH_TOKEN = newRefreshToken;
  await saveUserState(userDoc, {
    tiktokAccessToken: newAccessToken,
    tiktokRefreshToken: newRefreshToken,
    tiktokTokenExpiresAt: expiresAtDate,
    lastTokenRefreshAt: refreshedAtDate,
  });
  await appendTokenRefreshLog(userDoc, 'tiktok', true);
  return newAccessToken;
}

async function refreshMetaToken({ userDoc = null, currentToken = null } = {}) {
  const oldToken = currentToken || userDoc?.metaAccessToken || process.env.META_ACCESS_TOKEN || '';
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  if (!appId || !appSecret || !oldToken) return oldToken;

  try {
    const response = await axios.get(`https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`, {
      params: { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: oldToken },
    });
    const newToken = response.data?.access_token || oldToken;
    const expiresAtDate = new Date(Date.now() + Number(response.data?.expires_in || 60 * 86400) * 1000);
    process.env.META_ACCESS_TOKEN = newToken;
    await saveUserState(userDoc, { metaAccessToken: newToken, metaTokenExpiresAt: expiresAtDate, lastTokenRefreshAt: new Date() });
    await appendTokenRefreshLog(userDoc, 'meta', true);
    return newToken;
  } catch (_err) {
    await appendTokenRefreshLog(userDoc, 'meta', false);
    return oldToken;
  }
}

async function fetchTikTokAdSpendAndConversions(accessToken, advertiserId, adIds = [], userDoc = null) {
  const advId = advertiserId || userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const token = accessToken || userDoc?.tiktokAccessToken || process.env.TIKTOK_ACCESS_TOKEN;
  if (!token || !advId) return [];
  const today = new Date().toISOString().slice(0, 10);
  const filtering = adIds.length
    ? [{ field_name: 'ad_ids', filter_type: 'IN', filter_value: JSON.stringify(adIds.map(String)) }]
    : [{ field_name: 'ad_status', filter_type: 'IN', filter_value: JSON.stringify(['AD_STATUS_DELIVERY_OK']) }];
  try {
    const res = await axios.get('https://business-api.tiktok.com/open_api/v1.3/report/integrated/get/', {
      headers: { 'Access-Token': token },
      params: {
        advertiser_id: advId,
        report_type: 'BASIC',
        data_level: 'AUCTION_AD',
        dimensions: JSON.stringify(['ad_id']),
        metrics: JSON.stringify(['spend', 'conversion', 'impressions', 'clicks']),
        start_date: today,
        end_date: today,
        filtering: JSON.stringify(filtering),
      },
    });
    return res.data?.data?.list || [];
  } catch (_err) {
    return [];
  }
}

async function pauseTikTokAd(accessToken, advertiserId, adId, userDoc = null) {
  const advId = advertiserId || userDoc?.tiktokAdvertiserId || process.env.TIKTOK_ADVERTISER_ID;
  const token = accessToken || userDoc?.tiktokAccessToken || process.env.TIKTOK_ACCESS_TOKEN;
  const res = await axios.post(
    'https://business-api.tiktok.com/open_api/v1.3/ad/status/update/',
    { advertiser_id: advId, ad_ids: [String(adId)], opt_status: 'DISABLE' },
    { headers: { 'Access-Token': token, 'Content-Type': 'application/json' } }
  );
  return res.data;
}

async function fetchMetaCampaignSpendAndSales(accessToken, adAccountId, userDoc = null) {
  const token = accessToken || userDoc?.metaAccessToken || process.env.META_ACCESS_TOKEN;
  const rawAccount = adAccountId || userDoc?.metaAdAccountId || process.env.META_AD_ACCOUNT_ID;
  if (!token || !rawAccount) return [];
  const formattedAccount = rawAccount.startsWith('act_') ? rawAccount : `act_${rawAccount}`;
  try {
    const res = await axios.get(`https://graph.facebook.com/${META_GRAPH_VERSION}/${formattedAccount}/ads`, {
      params: { access_token: token, fields: 'id,name,status,insights.date_preset(today){spend,actions}', limit: 50 },
    });
    return (res.data?.data || []).map((ad) => {
      const insight = ad.insights?.data?.[0] || {};
      const purchase = (insight.actions || []).find((a) =>
        ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'].includes(a.action_type)
      );
      return { platform: 'meta', adId: ad.id, name: ad.name, status: ad.status, spend: Number(insight.spend || 0), sales: Number(purchase?.value || 0) };
    });
  } catch (_err) {
    return [];
  }
}

async function pauseMetaAd(accessToken, adId, userDoc = null) {
  const token = accessToken || userDoc?.metaAccessToken || process.env.META_ACCESS_TOKEN;
  const res = await axios.post(`https://graph.facebook.com/${META_GRAPH_VERSION}/${adId}`, null, {
    params: { access_token: token, status: 'PAUSED' },
  });
  return res.data;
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

async function generateLocalSlangScript({ product, country = 'US', language = 'English', slang = 'local street slang' }) {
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
    { headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' }, responseType: 'arraybuffer' }
  );
  return Buffer.from(response.data).toString('base64');
}

app.get('/api/health', async (_req, res) => {
  await ensureMongoConnected();
  res.json({
    ok: true,
    status: 'ok',
    hasSystemToken: Boolean(SYSTEM_TOKEN),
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
      await refreshTikTokToken({ userDoc: u }).catch(() => {});
      await refreshMetaToken({ userDoc: u }).catch(() => {});
    }
    return res.json({ ok: true, checked: users.length, time: new Date() });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/auth/session', async (req, res) => {
  const { shopDomain, email, plan } = req.body || {};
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
          plan: plan && PLANS[plan] ? plan : 'TRIAL',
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
  const activePlan = plan && PLANS[plan] ? plan : user?.plan || 'TRIAL';
  const payload = {
    userId: user?._id?.toString() || 'local-dev-user',
    shopDomain: user?.shopDomain || shopDomain || 'demo-store.myshopify.com',
    plan: activePlan,
  };
  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, user: { ...payload, trialEndsAt: user?.trialEndsAt || new Date(Date.now() + 3 * 86400000), plans: PLANS } });
});

app.get('/api/tokens/status', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  return res.json({
    tiktok: { configured: Boolean(userDoc?.tiktokAccessToken || process.env.TIKTOK_ACCESS_TOKEN), autoRefresh: true },
    meta: { configured: Boolean(userDoc?.metaAccessToken || process.env.META_ACCESS_TOKEN), autoRefresh: true },
    shopify: { connected: Boolean(userDoc?.shopifyAccessToken || process.env.SHOPIFY_ACCESS_TOKEN), neverExpires: true },
    lastTokenRefreshAt: userDoc?.lastTokenRefreshAt || null,
  });
});

app.post('/api/tokens/refresh-now', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const results = { tiktok: 'skipped', meta: 'skipped' };
  try { await refreshTikTokToken({ userDoc }); results.tiktok = 'refreshed'; } catch (err) { results.tiktok = `error: ${err.message}`; }
  try { await refreshMetaToken({ userDoc }); results.meta = 'checked'; } catch (err) { results.meta = `error: ${err.message}`; }
  return res.json({ ok: true, results, lastTokenRefreshAt: userDoc?.lastTokenRefreshAt || new Date() });
});

app.get('/api/shopify/auth', (req, res) => {
  const { shop } = req.query;
  if (!shop || !process.env.SHOPIFY_API_KEY) {
    return res.status(400).json({ error: 'shop query param and SHOPIFY_API_KEY are required' });
  }
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = process.env.SHOPIFY_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/shopify/callback`;
  const scopes = process.env.SHOPIFY_SCOPES || 'read_products,write_products';
  const authUrl = `https://${shop}/admin/oauth/authorize?client_id=${process.env.SHOPIFY_API_KEY}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;
  return res.json({ authUrl, state });
});

app.get('/api/shopify/callback', async (req, res) => {
  const { shop, code } = req.query;
  if (!shop || !code) return res.status(400).send('Missing shop or code in Shopify callback');
  if (req.query.hmac && !verifyShopifyHmac(req)) return res.status(401).send('Invalid Shopify HMAC signature');
  try {
    const tokenRes = await axios.post(`https://${shop}/admin/oauth/access_token`, {
      client_id: process.env.SHOPIFY_API_KEY,
      client_secret: process.env.SHOPIFY_API_SECRET,
      code,
    });
    const accessToken = tokenRes.data?.access_token;
    if (accessToken) {
      await saveUserState(memoryStore.user, { shopDomain: shop, shopifyAccessToken: accessToken, shopifyTokenInvalid: false });
    }
    return res.redirect(`/?shop=${encodeURIComponent(shop)}&shopify=connected`);
  } catch (_err) {
    return res.status(500).send('Shopify OAuth failed');
  }
});

app.post('/api/billing/subscribe', async (req, res) => {
  const { plan } = req.body || {};
  if (!PLANS[plan]) return res.status(400).json({ error: 'Invalid plan. Choose TRIAL, STARTER, PRO, or ULTRA.' });
  const userDoc = await resolveActiveUser(req.userPayload);
  await saveUserState(userDoc, { plan });
  return res.json({ message: `Plan updated to ${PLANS[plan].name}`, plan, details: PLANS[plan] });
});

app.post('/api/webhooks/app-subscriptions-update', async (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  return res.status(200).json({ ok: true, webhook: 'app_subscriptions/update' });
});

app.post('/api/webhooks/customers/data_request', (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  return res.status(200).json({ ok: true, webhook: 'customers/data_request' });
});

app.post('/api/webhooks/customers/redact', (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  return res.status(200).json({ ok: true, webhook: 'customers/redact' });
});

app.post('/api/webhooks/shop/redact', (req, res) => {
  if (!verifyShopifyHmac(req)) return res.status(401).json({ error: 'Invalid HMAC signature' });
  return res.status(200).json({ ok: true, webhook: 'shop/redact' });
});

app.post('/api/creative/script-and-voice', async (req, res) => {
  const { product, country = 'US', language = 'English', slang = 'local street slang', voiceId } = req.body || {};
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
      if (!voiceQuota.allowed) return res.status(403).json({ error: voiceQuota.reason, quota: voiceQuota });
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
    return res.status(500).json({ error: err.message || 'Failed to generate script' });
  }
});

app.post('/api/auto-kill/run', async (req, res) => {
  const userDoc = await resolveActiveUser(req.userPayload);
  const threshold = Number(req.body?.maxSpendWithoutSales ?? userDoc?.autoKillThreshold ?? process.env.AUTO_KILL_THRESHOLD ?? 25);
  const dryRun = Boolean(req.body?.dryRun);

  if (typeof req.body?.maxSpendWithoutSales === 'number' && threshold > 0) {
    await saveUserState(userDoc, { autoKillThreshold: threshold });
  }

  const actionsTaken = [];
  const evaluatedAds = [];

  const ttAds = await fetchTikTokAds(userDoc?.tiktokAccessToken, userDoc?.tiktokAdvertiserId, userDoc);
  const ttReports = await fetchTikTokAdSpendAndConversions(userDoc?.tiktokAccessToken, userDoc?.tiktokAdvertiserId, ttAds.map((a) => a.ad_id).filter(Boolean), userDoc);
  const reportMap = new Map();
  for (const row of ttReports) {
    const adId = String(row.dimensions?.ad_id || row.ad_id || '');
    const metrics = row.metrics || row;
    reportMap.set(adId, { spend: Number(metrics.spend || 0), sales: Number(metrics.conversion || 0) });
  }

  for (const ad of ttAds) {
    const adId = String(ad.ad_id);
    const stats = reportMap.get(adId) || { spend: 0, sales: 0 };
    const shouldKill = stats.spend >= threshold && stats.sales === 0;
    evaluatedAds.push({ platform: 'tiktok', adId, name: ad.ad_name || `TikTok Ad ${adId}`, ...stats, shouldKill });
    if (shouldKill && !dryRun) {
      await pauseTikTokAd(userDoc?.tiktokAccessToken, userDoc?.tiktokAdvertiserId, adId, userDoc);
      actionsTaken.push({ platform: 'tiktok', adId, spend: stats.spend });
    }
  }

  const metaAds = await fetchMetaCampaignSpendAndSales(userDoc?.metaAccessToken, userDoc?.metaAdAccountId, userDoc);
  for (const ad of metaAds) {
    const shouldKill = ad.spend >= threshold && ad.sales === 0;
    evaluatedAds.push({ ...ad, name: ad.name || `Meta Ad ${ad.adId}`, shouldKill });
    if (shouldKill && !dryRun) {
      await pauseMetaAd(userDoc?.metaAccessToken, ad.adId, userDoc);
      actionsTaken.push({ platform: 'meta', adId: ad.adId, spend: ad.spend });
    }
  }

  return res.json({
    threshold,
    dryRun,
    evaluatedCount: evaluatedAds.length,
    killedCount: dryRun ? evaluatedAds.filter((a) => a.shouldKill).length : actionsTaken.length,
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
      // Fallback defaults
    }
  }

  return res.json({ product, language: lang, country, headline, caption, creativeIdea });
});

app.get('/api/meta-ads', async (req, res) => {
  try {
    const token = extractBearerToken(req) || SYSTEM_TOKEN;
    if (!token) {
      return res.status(200).json({ ads: [] });
    }

    const q = String((req.query && req.query.q) || 'gadget').trim() || 'gadget';
    const country = String((req.query && req.query.country) || 'US').trim().toUpperCase() || 'US';
    const category = String((req.query && req.query.category) || 'All Categories').trim() || 'All Categories';

    const response = await axios.get(`https://graph.facebook.com/${META_GRAPH_VERSION}/ads_archive`, {
      params: {
        access_token: token,
        ad_reached_countries: JSON.stringify([country]),
        search_terms: q,
        ad_active_status: 'ACTIVE',
        fields: 'id,page_name,ad_creative_bodies,ad_creative_link_titles,ad_snapshot_url',
        limit: 12,
      },
    });

    const rawList = Array.isArray(response.data?.data) ? response.data.data : [];
    const ads = rawList.map((item, idx) => {
      const bodies = Array.isArray(item.ad_creative_bodies) ? item.ad_creative_bodies : [];
      const titles = Array.isArray(item.ad_creative_link_titles) ? item.ad_creative_link_titles : [];
      const headline = String(titles[0] || bodies[0] || item.page_name || 'Meta Ad').slice(0, 120);
      return {
        id: item.id || `meta-live-${idx}`,
        headline,
        advertiserName: item.page_name || 'Meta Advertiser',
        category,
        country,
        winningScore: 88,
        price: '',
        photo: '',
        isDemo: false,
        adLink: item.ad_snapshot_url || 'https://www.facebook.com/ads/library/',
      };
    });

    return res.status(200).json({ ads });
  } catch (err) {
    const payload = err && err.response ? err.response.data : null;
    const statusCode = err && err.response ? err.response.status : 0;
    if (isTokenExpiredError(payload, statusCode)) {
      return res.status(200).json({ ads: [], error: 'TOKEN_EXPIRED' });
    }
    return res.status(200).json({
      ads: [],
      error: 'META_API_ERROR',
      metaMessage: payload?.error?.message || err.message,
      metaCode: payload?.error?.code,
      metaSubcode: payload?.error?.error_subcode,
    });
  }
});

module.exports = app;

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => {
    console.log(`AdPulse AI server running on port ${port}`);
  });
}
