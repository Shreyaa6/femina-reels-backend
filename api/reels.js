import {
  DEFAULT_LIMIT,
  InstagramApiError,
  MAX_LIMIT,
  fetchInstagramReels,
} from '../lib/instagram.js';

const DEFAULT_USERNAME = 'femina_exclusif';
const DEFAULT_CACHE_TTL_SECONDS = 900; // 15 minutes — keeps Meta CDN media URLs fresh
const MIN_CACHE_TTL_SECONDS = 60;
const MAX_CACHE_TTL_SECONDS = 3600;
const MAX_STALE_SECONDS = 3600; // Serve stale cache up to 1 hour if Meta API temporarily fails

/**
 * Instance-local in-memory cache.
 *
 * Limitations on Vercel Serverless:
 * - State is scoped to a single warm Node.js function instance.
 * - Cold starts start with an empty cache, and concurrent instances do not share memory.
 * - To minimize Meta API calls across all instances, this is paired with Vercel Edge CDN
 *   caching via `Cache-Control: public, s-maxage=..., stale-while-revalidate=300`.
 */
const cacheState = {
  reels: null,
  fetchedAt: 0,
  inFlight: null,
};

/**
 * Parse configurable cache TTL from CACHE_TTL_SECONDS, clamped to safe bounds.
 */
function getCacheTtlSeconds() {
  const raw = process.env.CACHE_TTL_SECONDS;
  if (!raw) {
    return DEFAULT_CACHE_TTL_SECONDS;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < MIN_CACHE_TTL_SECONDS) {
    return MIN_CACHE_TTL_SECONDS;
  }

  return Math.min(parsed, MAX_CACHE_TTL_SECONDS);
}

/**
 * Validate and parse the optional `limit` query parameter.
 * Returns `{ valid: true, limit }` or `{ valid: false, error }`.
 */
function parseLimitParam(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === '') {
    return { valid: true, limit: DEFAULT_LIMIT };
  }

  const value = Array.isArray(rawLimit) ? rawLimit[0] : String(rawLimit).trim();
  if (!/^\d+$/.test(value)) {
    return { valid: false, error: 'Query parameter "limit" must be a positive integer.' };
  }

  const parsed = Number.parseInt(value, 10);
  if (parsed < 1) {
    return { valid: false, error: 'Query parameter "limit" must be at least 1.' };
  }

  return { valid: true, limit: Math.min(parsed, MAX_LIMIT) };
}

/**
 * Apply CORS and security headers for public Shopify storefront consumption.
 */
function setCommonHeaders(res) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN?.trim() || '*';
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

/**
 * Fetch up to MAX_LIMIT reels with in-flight request deduplication so concurrent
 * requests on the same warm instance share a single Meta Graph API call.
 */
async function getReelsWithDeduplication() {
  if (!cacheState.inFlight) {
    cacheState.inFlight = fetchInstagramReels({ limit: MAX_LIMIT })
      .then((reels) => {
        cacheState.reels = reels;
        cacheState.fetchedAt = Date.now();
        return reels;
      })
      .finally(() => {
        cacheState.inFlight = null;
      });
  }

  return cacheState.inFlight;
}

/**
 * Vercel Serverless Function handler for `GET /api/reels`.
 */
export default async function handler(req, res) {
  setCommonHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return res.status(405).json({
      success: false,
      error: 'Method not allowed. Use GET.',
    });
  }

  const limitCheck = parseLimitParam(req.query?.limit);
  if (!limitCheck.valid) {
    return res.status(400).json({
      success: false,
      error: limitCheck.error,
    });
  }

  const limit = limitCheck.limit;
  const ttlSeconds = getCacheTtlSeconds();
  const ttlMs = ttlSeconds * 1000;
  const now = Date.now();
  const username = process.env.INSTAGRAM_USERNAME?.trim() || DEFAULT_USERNAME;

  res.setHeader(
    'Cache-Control',
    `public, s-maxage=${ttlSeconds}, stale-while-revalidate=300`
  );

  // Serve from instance-local cache when fresh
  if (cacheState.reels && now - cacheState.fetchedAt < ttlMs) {
    const sliced = cacheState.reels.slice(0, limit);
    res.setHeader('X-Cache', 'HIT');
    return res.status(200).json({
      success: true,
      username,
      count: sliced.length,
      reels: sliced,
    });
  }

  try {
    const reels = await getReelsWithDeduplication();
    const sliced = reels.slice(0, limit);
    res.setHeader('X-Cache', 'MISS');
    return res.status(200).json({
      success: true,
      username,
      count: sliced.length,
      reels: sliced,
    });
  } catch (error) {
    const hasUsableStaleCache =
      cacheState.reels && now - cacheState.fetchedAt < MAX_STALE_SECONDS * 1000;

    if (hasUsableStaleCache) {
      const sliced = cacheState.reels.slice(0, limit);
      res.setHeader('X-Cache', 'STALE');
      return res.status(200).json({
        success: true,
        username,
        count: sliced.length,
        reels: sliced,
      });
    }

    // Log only non-sensitive error metadata
    console.error('[api/reels] Failed to fetch Reels:', {
      name: error?.name || 'Error',
      message: error instanceof InstagramApiError
        ? error.message
        : (error?.message || 'Unexpected non-Instagram error'),
      code: error instanceof InstagramApiError ? error.code : null,
      statusCode: error instanceof InstagramApiError ? error.statusCode : 500,
      isAuthError: error instanceof InstagramApiError ? error.isAuthError : false,
      isRateLimit: error instanceof InstagramApiError ? error.isRateLimit : false,
    });

    const statusCode = error instanceof InstagramApiError ? error.statusCode : 500;
    const publicMessage =
      error instanceof InstagramApiError && error.isRateLimit
        ? 'Instagram API rate limit reached. Please try again shortly.'
        : 'Unable to fetch Instagram Reels at this time.';

    res.setHeader('Cache-Control', 'no-store');
    return res.status(statusCode).json({
      success: false,
      error: publicMessage,
    });
  }
}
