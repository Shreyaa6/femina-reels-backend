# Femina Exclusif — Instagram Reels Backend

A lightweight, production-ready Node.js backend built for Vercel Serverless Functions. It fetches Instagram Reels for **Femina Exclusif** (`@femina_exclusif`) via the Meta Instagram Graph API and exposes a public, cached JSON endpoint (`GET /api/reels`) for consumption by a custom Shopify storefront section.

```text
Meta Graph API → Vercel Node.js Backend (/api/reels) → Public JSON API → Shopify Custom Reels Section
```

---

## 1. How the Backend Works

1. **Public Endpoint (`api/reels.js`)**:
   - Handles `GET /api/reels` (plus `OPTIONS` for CORS preflight).
   - Validates the optional `limit` query parameter (defaults to `10`, clamped to a safe maximum of `20`).
   - Serves cached Reels when fresh, or triggers a refresh via `lib/instagram.js`.
   - Uses **in-flight request deduplication** so concurrent requests on the same warm instance share a single Meta API call.
   - Sets `Cache-Control: public, s-maxage=<ttl>, stale-while-revalidate=300` so Vercel's Edge Network caches responses at the CDN layer.
   - Returns stale cached data (up to 1 hour old) if the Meta API temporarily fails or rate-limits.

2. **Meta Graph API Client (`lib/instagram.js`)**:
   - Connects to `https://graph.facebook.com/<version>/<account_id>/media` using native `fetch` with an 8-second `AbortSignal.timeout`.
   - Sends the access token in the `Authorization: Bearer <token>` header (never in URL query strings, logs, or responses).
   - Requests `id, caption, media_type, media_product_type, media_url, permalink, thumbnail_url, timestamp`.
   - Filters strictly for Reels (`media_product_type === "REELS"` and `media_type === "VIDEO"` with a valid `media_url`).
   - Paginates through `paging.cursors.after` (up to 5 pages) until the requested number of Reels is collected.

3. **Caching & Expiring Media URLs**:
   - Meta CDN video and thumbnail URLs expire periodically. The default `CACHE_TTL_SECONDS` is `900` (15 minutes) to keep URLs fresh while minimizing Meta API calls.
   - **Instance-local cache limitation**: The in-memory cache in `api/reels.js` is scoped to a single warm Vercel serverless instance. Cold starts begin with an empty cache, and concurrent instances do not share memory. Setting `Cache-Control: public, s-maxage=...` delegates cross-instance caching to Vercel's Edge Network.

---

## 2. Install Dependencies

This project uses zero runtime dependencies and native Node.js `fetch` (Node.js `>=20.0.0`).

For local syntax checking:

```bash
npm run check
```

To run the serverless function locally with Vercel CLI, install the Vercel CLI globally (if not already installed):

```bash
npm install -g vercel
```

---

## 3. Configure Environment Variables Locally

1. Copy `.env.example` to `.env.local` (for Vercel CLI) or `.env`:

   ```bash
   cp .env.example .env.local
   ```

2. Fill in your real values in `.env.local` (never commit `.env` or `.env.local` — both are in `.gitignore`):

   | Variable | Required | Description | Example |
   | --- | --- | --- | --- |
   | `INSTAGRAM_ACCESS_TOKEN` | Yes | Long-lived Meta Graph API access token | `EAAG...` |
   | `INSTAGRAM_ACCOUNT_ID` | Yes | Instagram Business Account ID | `17841447493423959` |
   | `META_GRAPH_API_VERSION` | Yes | Meta Graph API version | `v22.0` |
   | `INSTAGRAM_USERNAME` | No | Username returned in JSON (`femina_exclusif` default) | `femina_exclusif` |
   | `CACHE_TTL_SECONDS` | No | Cache TTL in seconds (`900` default, range `60`–`3600`) | `900` |
   | `ALLOWED_ORIGIN` | No | CORS `Access-Control-Allow-Origin` (`*` default) | `https://feminaexclusif.com` |

---

## 4. Test the API Locally

Start the local Vercel development server:

```bash
vercel dev
```

Then test the endpoint in another terminal:

```bash
# Default (latest 10 Reels)
curl -i http://localhost:3000/api/reels

# Custom limit (max 20)
curl -i "http://localhost:3000/api/reels?limit=5"

# Invalid limit validation check (returns HTTP 400)
curl -i "http://localhost:3000/api/reels?limit=abc"
```

Expected response format:

```json
{
  "success": true,
  "username": "femina_exclusif",
  "count": 1,
  "reels": [
    {
      "id": "INSTAGRAM_MEDIA_ID",
      "caption": "Example caption",
      "media_type": "VIDEO",
      "media_url": "https://example.com/video.mp4",
      "thumbnail_url": "https://example.com/thumbnail.jpg",
      "permalink": "https://www.instagram.com/reel/example/",
      "timestamp": "2026-12-27T10:00:00+0000"
    }
  ]
}
```

---

## 5. Push the Repository to GitHub

Create a new private repository named `femina-reels-backend` on GitHub, then run:

```bash
git init
git add .
git commit -m "Initial commit: Femina Exclusif Instagram Reels backend"
git branch -M main
git remote add origin https://github.com/<YOUR_GITHUB_USERNAME>/femina-reels-backend.git
git push -u origin main
```

---

## 6. Import and Deploy on Vercel

1. Log in to [Vercel](https://vercel.com/).
2. Click **Add New… → Project**.
3. Import your private `femina-reels-backend` GitHub repository.
4. Keep the Framework Preset as **Other** (Vercel automatically detects `api/reels.js` as a Serverless Function).
5. Before or right after importing, configure the Environment Variables (see Step 7), then click **Deploy**.

---

## 7. Configure Vercel Environment Variables

In your Vercel project dashboard:

1. Go to **Settings → Environment Variables**.
2. Add the following variables for **Production**, **Preview**, and **Development**:
   - `INSTAGRAM_ACCESS_TOKEN` = *(your long-lived Meta Graph API token)*
   - `INSTAGRAM_ACCOUNT_ID` = `17841447493423959`
   - `META_GRAPH_API_VERSION` = `v22.0`
   - *(Optional)* `CACHE_TTL_SECONDS` = `900`
   - *(Optional)* `ALLOWED_ORIGIN` = `https://your-shopify-domain.com`
3. Trigger a **Redeploy** if you added variables after the first deployment.

---

## 8. Test the Deployed `/api/reels` Endpoint

Once deployed, replace `<your-project>.vercel.app` with your Vercel domain:

```bash
curl -i "https://<your-project>.vercel.app/api/reels?limit=10"
```

Verify:
- HTTP status is `200 OK`.
- `Content-Type` is `application/json; charset=utf-8`.
- `Cache-Control` header is present (`public, s-maxage=900, stale-while-revalidate=300`).
- `reels` array contains only video Reels (`media_type: "VIDEO"`).

---

## 9. How Shopify Will Consume the API

Your custom Shopify Liquid section can fetch the public endpoint directly from storefront JavaScript:

```javascript
async function loadFeminaReels(limit = 8) {
  const endpoint = `https://<your-project>.vercel.app/api/reels?limit=${limit}`;

  const response = await fetch(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`Failed to load reels: ${response.status}`);
  }

  const data = await response.json();
  if (!data.success || !Array.isArray(data.reels)) {
    return [];
  }

  return data.reels;
}
```

Each item in `data.reels` provides:
- `id`: Instagram media ID
- `media_url`: Direct MP4 video URL for `<video>` playback
- `thumbnail_url`: Poster image URL for `<video poster="...">`
- `permalink`: Link to the Reel on Instagram
- `caption`: Reel caption text
- `timestamp`: ISO 8601 publish timestamp
