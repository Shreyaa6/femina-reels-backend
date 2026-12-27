const DEFAULT_API_VERSION = 'v22.0';
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const PAGE_SIZE = 25;
const MAX_PAGES = 5;
const REQUEST_TIMEOUT_MS = 8000;

const MEDIA_FIELDS = [
  'id',
  'caption',
  'media_type',
  'media_product_type',
  'media_url',
  'permalink',
  'thumbnail_url',
  'timestamp',
].join(',');

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);

export { DEFAULT_LIMIT, MAX_LIMIT };

/**
 * Custom error for Meta Graph API and configuration failures.
 * Never includes access tokens or sensitive environment values.
 */
export class InstagramApiError extends Error {
  constructor(message, { statusCode = 502, code = null, isAuthError = false, isRateLimit = false, isRetryable = false } = {}) {
    super(sanitizeMessage(message));
    this.name = 'InstagramApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.isAuthError = isAuthError;
    this.isRateLimit = isRateLimit;
    this.isRetryable = isRetryable;
  }
}

/**
 * Strip any accidental access_token query parameters from error messages.
 */
function sanitizeMessage(message) {
  return String(message || 'Unknown Instagram API error').replace(/access_token=[^&\s]+/gi, 'access_token=[REDACTED]');
}

/**
 * Read and validate required Meta Graph API configuration from environment variables.
 */
function getConfig() {
  const accessToken = process.env.INSTAGRAM_ACCESS_TOKEN?.trim();
  const accountId = process.env.INSTAGRAM_ACCOUNT_ID?.trim();
  const apiVersion = (process.env.META_GRAPH_API_VERSION?.trim() || DEFAULT_API_VERSION);

  if (!accessToken) {
    throw new InstagramApiError('Missing INSTAGRAM_ACCESS_TOKEN configuration.', {
      statusCode: 500,
      isAuthError: true,
    });
  }

  if (!accountId || !/^\d+$/.test(accountId)) {
    throw new InstagramApiError('Invalid or missing INSTAGRAM_ACCOUNT_ID configuration.', {
      statusCode: 500,
    });
  }

  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    throw new InstagramApiError('Invalid META_GRAPH_API_VERSION format.', {
      statusCode: 500,
    });
  }

  return { accessToken, accountId, apiVersion };
}

/**
 * Build a Meta Graph API media endpoint URL without embedding the access token in the query string.
 */
function buildMediaUrl({ apiVersion, accountId, afterCursor }) {
  const url = new URL(`https://graph.facebook.com/${apiVersion}/${accountId}/media`);
  url.searchParams.set('fields', MEDIA_FIELDS);
  url.searchParams.set('limit', String(PAGE_SIZE));

  if (afterCursor) {
    url.searchParams.set('after', afterCursor);
  }

  return url.toString();
}

/**
 * Map a raw Meta Graph API media item to the public Reel shape.
 */
function mapReel(item) {
  return {
    id: item.id,
    caption: item.caption ?? '',
    media_type: item.media_type,
    media_url: item.media_url,
    thumbnail_url: item.thumbnail_url ?? null,
    permalink: item.permalink ?? null,
    timestamp: item.timestamp ?? null,
  };
}

/**
 * Fetch a single page from the Meta Graph API with timeout and structured error handling.
 */
async function fetchMediaPage({ url, accessToken, fetchImpl }) {
  let response;

  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new InstagramApiError('Meta Graph API request timed out.', {
        statusCode: 504,
        isRetryable: true,
      });
    }

    throw new InstagramApiError('Network error while contacting Meta Graph API.', {
      statusCode: 502,
      isRetryable: true,
    });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new InstagramApiError(`Invalid JSON response from Meta Graph API (HTTP ${response.status}).`, {
      statusCode: 502,
      isRetryable: response.status >= 500,
    });
  }

  if (!response.ok || payload?.error) {
    const apiError = payload?.error || {};
    const code = apiError.code ?? null;
    const isAuthError = code === 190 || response.status === 401;
    const isRateLimit = response.status === 429 || RATE_LIMIT_CODES.has(code);
    const isRetryable = isRateLimit || response.status >= 500;

    let statusCode = 502;
    if (isRateLimit) {
      statusCode = 429;
    } else if (isAuthError) {
      statusCode = 502;
    }

    throw new InstagramApiError(
      apiError.message || `Meta Graph API returned HTTP ${response.status}.`,
      {
        statusCode,
        code,
        isAuthError,
        isRateLimit,
        isRetryable,
      }
    );
  }

  return payload;
}

/**
 * Fetch the latest Instagram Reels for the configured Instagram Business account.
 * Paginates through the account's media feed until `limit` Reels are collected or pages are exhausted.
 *
 * @param {object} [options]
 * @param {number} [options.limit=10] Maximum number of Reels to return (1..20).
 * @param {typeof fetch} [options.fetchImpl=fetch] Optional fetch implementation for testing.
 * @returns {Promise<Array<object>>}
 */
export async function fetchInstagramReels({ limit = DEFAULT_LIMIT, fetchImpl = fetch } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const { accessToken, accountId, apiVersion } = getConfig();

  const reels = [];
  let afterCursor = null;
  let pagesFetched = 0;

  while (reels.length < safeLimit && pagesFetched < MAX_PAGES) {
    const url = buildMediaUrl({ apiVersion, accountId, afterCursor });
    const payload = await fetchMediaPage({ url, accessToken, fetchImpl });
    pagesFetched += 1;

    const items = Array.isArray(payload?.data) ? payload.data : [];
    for (const item of items) {
      if (
        item?.media_product_type === 'REELS' &&
        item?.media_type === 'VIDEO' &&
        typeof item?.media_url === 'string' &&
        item.media_url.length > 0
      ) {
        reels.push(mapReel(item));
        if (reels.length >= safeLimit) {
          break;
        }
      }
    }

    const nextCursor = payload?.paging?.cursors?.after;
    const hasNextPage = Boolean(payload?.paging?.next && nextCursor);
    if (!hasNextPage) {
      break;
    }

    afterCursor = nextCursor;
  }

  return reels;
}
