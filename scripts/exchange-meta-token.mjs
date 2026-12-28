#!/usr/bin/env node

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const DEFAULT_API_VERSION = 'v27.0';
const TARGET_PAGE_ID = '157445581019383';
const TARGET_IG_ACCOUNT_ID = '17841447493423959';
const REQUEST_TIMEOUT_MS = 10000;

/**
 * Redact known secret values, credential query params, and full Graph URLs from error text.
 */
function sanitizeText(text, secrets = []) {
  let output = String(text || 'Unknown error');

  for (const secret of secrets) {
    if (secret) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  output = output
    .replace(/(client_secret|fb_exchange_token|access_token)=[^&\s]+/gi, '$1=[REDACTED]')
    .replace(/https:\/\/graph\.facebook\.com\/[^\s]+/gi, 'https://graph.facebook.com/[REDACTED_URL]');

  return output;
}

/**
 * Read and validate required environment variables.
 */
function getConfig() {
  const appId = process.env.META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET?.trim();
  const shortLivedToken = process.env.META_SHORT_LIVED_USER_TOKEN?.trim();
  const apiVersion = process.env.META_GRAPH_API_VERSION?.trim() || DEFAULT_API_VERSION;

  const missing = [];
  if (!appId) missing.push('META_APP_ID');
  if (!appSecret) missing.push('META_APP_SECRET');
  if (!shortLivedToken) missing.push('META_SHORT_LIVED_USER_TOKEN');

  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missing.join(', ')}`);
  }

  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    throw new Error('Invalid META_GRAPH_API_VERSION format. Expected format like v27.0.');
  }

  return { appId, appSecret, shortLivedToken, apiVersion };
}

/**
 * Perform a Graph API GET request and return parsed JSON with sanitized error handling.
 */
async function graphGetJson(url, { bearerToken, secrets = [] } = {}) {
  const headers = { Accept: 'application/json' };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('Meta Graph API request timed out.');
    }
    throw new Error(`Network error contacting Meta Graph API: ${sanitizeText(error?.message, secrets)}`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`Invalid JSON response from Meta Graph API (HTTP ${response.status}).`);
  }

  if (!response.ok || payload?.error) {
    const apiMessage = payload?.error?.message || `HTTP ${response.status}`;
    const apiCode = payload?.error?.code ? ` (code ${payload.error.code})` : '';
    throw new Error(`Meta Graph API error${apiCode}: ${sanitizeText(apiMessage, secrets)}`);
  }

  return payload;
}

async function main() {
  let secrets = [];

  try {
    const { appId, appSecret, shortLivedToken, apiVersion } = getConfig();
    secrets = [appSecret, shortLivedToken];

    // 1. Exchange short-lived User Access Token for a long-lived User Access Token
    const exchangeUrl = new URL(`https://graph.facebook.com/${apiVersion}/oauth/access_token`);
    exchangeUrl.searchParams.set('grant_type', 'fb_exchange_token');
    exchangeUrl.searchParams.set('client_id', appId);
    exchangeUrl.searchParams.set('client_secret', appSecret);
    exchangeUrl.searchParams.set('fb_exchange_token', shortLivedToken);

    const exchangeData = await graphGetJson(exchangeUrl.toString(), { secrets });
    const longLivedUserToken = exchangeData?.access_token;

    if (!longLivedUserToken) {
      throw new Error('Token exchange succeeded but did not return an access_token.');
    }
    secrets.push(longLivedUserToken);

    // 1b. Inspect the long-lived User Access Token via /debug_token
    const appAccessToken = `${appId}|${appSecret}`;
    secrets.push(appAccessToken);

    const debugUrl = new URL(`https://graph.facebook.com/${apiVersion}/debug_token`);
    debugUrl.searchParams.set('input_token', longLivedUserToken);
    debugUrl.searchParams.set('access_token', appAccessToken);

    const debugResponse = await graphGetJson(debugUrl.toString(), { secrets });
    const debugData = debugResponse?.data || {};
    const granularScopes = Array.isArray(debugData.granular_scopes)
      ? debugData.granular_scopes.map((item) => ({
          scope: item?.scope ?? null,
          target_ids: Array.isArray(item?.target_ids) ? item.target_ids : [],
        }))
      : [];

    console.log('[/debug_token]');
    console.log(`- is_valid: ${debugData.is_valid ?? null}`);
    console.log(`- app_id: ${debugData.app_id ?? null}`);
    console.log(`- application: ${debugData.application ?? null}`);
    console.log(`- user_id: ${debugData.user_id ?? null}`);
    console.log(`- expires_at: ${debugData.expires_at ?? null}`);
    console.log(`- data_access_expires_at: ${debugData.data_access_expires_at ?? null}`);
    console.log(`- scopes: ${JSON.stringify(Array.isArray(debugData.scopes) ? debugData.scopes : [])}`);
    console.log(`- granular_scopes: ${JSON.stringify(granularScopes)}`);

    // 2. Fetch the Page and its Page Access Token directly using the long-lived User Access Token
    const pageUrl = new URL(`https://graph.facebook.com/${apiVersion}/${TARGET_PAGE_ID}`);
    pageUrl.searchParams.set('fields', 'id,name,access_token,instagram_business_account{id,username}');

    const pageData = await graphGetJson(pageUrl.toString(), {
      bearerToken: longLivedUserToken,
      secrets,
    });

    if (pageData?.access_token) {
      secrets.push(pageData.access_token);
    }

    if (pageData?.id !== TARGET_PAGE_ID) {
      throw new Error(`Expected Page ID ${TARGET_PAGE_ID}, but received ${pageData?.id || 'none'}.`);
    }

    if (!pageData?.access_token) {
      throw new Error(`Page ID ${TARGET_PAGE_ID} did not include an access_token.`);
    }

    const igAccount = pageData?.instagram_business_account;
    if (igAccount?.username !== 'femina_exclusif') {
      throw new Error(
        `Expected Instagram username femina_exclusif, but received ${igAccount?.username || 'none'}.`
      );
    }

    const pageAccessToken = pageData.access_token;

    // 3. Verify the Page Access Token against the Instagram Business Account
    const igUrl = new URL(`https://graph.facebook.com/${apiVersion}/${TARGET_IG_ACCOUNT_ID}`);
    igUrl.searchParams.set('fields', 'id,username');

    const igData = await graphGetJson(igUrl.toString(), {
      bearerToken: pageAccessToken,
      secrets,
    });

    if (igData?.username !== 'femina_exclusif') {
      throw new Error(
        `Page token verification returned unexpected Instagram username: ${igData?.username || 'none'}.`
      );
    }

    const outputPath = resolve(process.cwd(), '.page-token.local');
    await writeFile(outputPath, `INSTAGRAM_ACCESS_TOKEN=${pageAccessToken}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    console.log('Meta Page & Instagram Token Verification Succeeded:');
    console.log(`Page Name: ${pageData.name}`);
    console.log(`Page ID: ${pageData.id}`);
    console.log(`Instagram Username: ${igData.username}`);
    console.log('Saved Page Access Token to .page-token.local (not printed for security).');
  } catch (error) {
    console.error(`[exchange-meta-token] Failed: ${sanitizeText(error?.message, secrets)}`);
    process.exitCode = 1;
  }
}

await main();
