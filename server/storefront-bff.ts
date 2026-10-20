/**
 * Storefront BFF Shell (`/api/storefront/v1/*`).
 *
 * Security & Architecture Guarantees:
 * - Browser calls ONLY same-origin `/api/storefront/v1/*` endpoints.
 * - Manages `HttpOnly; SameSite=Lax` storefront session cookie (`gayraa_sf_sid`).
 * - Echoes `X-Correlation-Id` on every response and error envelope.
 * - Rejects browser attempts to pass privileged tenant or admin headers (`X-Tenant-DB`, `X-Kalp-Tenant`).
 * - Never emits `Access-Control-Allow-Origin: *` for credentialed flows.
 * - Keeps upstream Kalp Business Core integration as an explicit unavailable stub (HTTP 503)
 *   until the official Kalp Business API contract is provisioned.
 * - Never serves fake demo fixtures as live data on `/api/storefront/v1/*`.
 */

import crypto from 'crypto';
import express, { type Request, type Response, type Router } from 'express';
import { GAYRAA_NAVIGATION } from '../src/config/navigation.ts';
import { buildStorefrontCapabilities, GAYRAA_STOREFRONT_CONFIG } from '../src/config/storefront.ts';

const SESSION_COOKIE_NAME = 'gayraa_sf_sid';
const FORBIDDEN_CLIENT_HEADERS = [
  'x-tenant-db',
  'x-tenant-slug',
  'x-kalp-tenant',
  'x-kalp-admin-key',
  'x-mongo-uri',
  'authorization',
  'auth-token',
];
const ORDER_PROOF_COOKIE_NAME = 'gayraa_order_proof';

export interface StorefrontBffOptions {
  fetchImpl?: typeof fetch;
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  if (!cookieHeader) return {};
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

function ensureSessionCookie(req: Request, res: Response): string {
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies[SESSION_COOKIE_NAME];
  if (existing && /^[a-zA-Z0-9_-]{12,64}$/.test(existing)) {
    return existing;
  }
  const sid = `sf_${crypto.randomBytes(12).toString('hex')}`;
  const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${sid}; Path=/; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}`
  );
  return sid;
}

function resolveCorrelationId(req: Request, res: Response): string {
  const incoming = req.headers['x-correlation-id'] || req.headers['x-request-id'];
  const raw = Array.isArray(incoming) ? incoming[0] : incoming;
  const clean =
    raw && /^[a-zA-Z0-9._-]{4,64}$/.test(raw)
      ? raw
      : `bff_${crypto.randomBytes(8).toString('hex')}`;
  res.setHeader('X-Correlation-Id', clean);
  return clean;
}

export interface UpstreamKalpConfigStatus {
  upstreamConfigured: boolean;
  liveKalpConnected: boolean;
  reason: string;
}

export function getKalpUpstreamStatus(): UpstreamKalpConfigStatus {
  const hasUpstreamUrl = Boolean(process.env.KALP_UPSTREAM_BASE_URL?.trim());
  const hasTenantId = Boolean(process.env.KALP_TENANT_ID?.trim());

  if (!hasUpstreamUrl || !hasTenantId) {
    return {
      upstreamConfigured: false,
      liveKalpConnected: false,
      reason:
        'Kalp Business Core upstream environment (KALP_UPSTREAM_BASE_URL / KALP_TENANT_ID) is not configured on the storefront BFF. Refusing to serve fabricated live catalog or checkout data.',
    };
  }

  return {
    upstreamConfigured: true,
    liveKalpConnected: false,
    reason:
      'Kalp upstream stub: Official Kalp Business API adapter contract is pending Stage B implementation. Refusing to return mock data from /api/storefront/v1/*.',
  };
}

function respondUpstreamUnavailable(req: Request, res: Response): void {
  const status = getKalpUpstreamStatus();
  const correlationId = String(res.getHeader('X-Correlation-Id') || resolveCorrelationId(req, res));
  res.status(503).json({
    error: {
      code: 'UPSTREAM_UNAVAILABLE',
      message: status.reason,
      recoverable: true,
      correlationId,
    },
  });
}

function upstreamConfig() {
  const baseUrl = process.env.KALP_UPSTREAM_BASE_URL?.trim().replace(/\/$/, '');
  const tenantSlug = process.env.KALP_TENANT_ID?.trim();
  const credential = process.env.KALP_SERVER_API_CREDENTIAL?.trim();
  return baseUrl && tenantSlug ? { baseUrl, tenantSlug, credential } : null;
}

function upstreamHeaders(correlationId: string, credential?: string): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Correlation-Id': correlationId,
    ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
  };
}

async function readJson(response: globalThis.Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function proxyError(res: Response, response: globalThis.Response, payload: unknown, correlationId: string) {
  const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  res.status(response.status).json({ error: {
    code: response.status === 404 ? 'NOT_FOUND' : response.status === 429 ? 'RATE_LIMITED' : response.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'VALIDATION_ERROR',
    message: String(record.detail || record.message || 'Kalp Business API request failed.'),
    recoverable: response.status >= 429,
    correlationId,
  }});
}

function money(value: unknown, currency = 'INR', majorUnits = false) {
  const numeric = Number(value || 0);
  return { amountMinor: majorUnits ? Math.round(numeric * 100) : Math.round(numeric), currency, minorUnitDigits: 2 };
}

function imageFor(raw: Record<string, unknown>, productId: string, title: string) {
  const media = Array.isArray(raw.media) ? raw.media : Array.isArray(raw.images) ? raw.images : [];
  const first = media[0] && typeof media[0] === 'object' ? media[0] as Record<string, unknown> : {};
  const url = String(first.url || first.src || raw.imageUrl || raw.image || '');
  return { id: String(first.id || `${productId}-primary`), url, alt: String(first.alt || title), width: Number(first.width || 900), height: Number(first.height || 1200), aspectRatio: '3:4' as const, isDemoFixture: false };
}

function mapProduct(raw: Record<string, unknown>) {
  const id = String(raw.id || raw._id || '');
  const title = String(raw.name || raw.title || 'Catalog item');
  const variants = Array.isArray(raw.variants) ? raw.variants as Record<string, unknown>[] : [];
  const currency = String(variants[0]?.currency || raw.currency || 'INR');
  const explicitPriceMinor = variants[0]?.priceMinor ?? variants[0]?.price_minor ?? raw.priceMinor ?? raw.price_minor;
  const priceValue = explicitPriceMinor ?? variants[0]?.price ?? raw.price;
  const mappedVariants = variants.map((variant) => ({
    id: String(variant.id || variant._id || variant.sku || ''), sku: String(variant.sku || ''), title: String(variant.title || variant.label || variant.sku || title),
    selectedOptions: (variant.optionValues || variant.selectedOptions || {}) as Record<string, string>, price: money(variant.priceMinor ?? variant.price_minor ?? variant.price, String(variant.currency || currency), variant.priceMinor == null && variant.price_minor == null),
    availability: Number(variant.stock ?? variant.inventory_quantity ?? 0) > 0 ? 'IN_STOCK' : 'OUT_OF_STOCK',
  }));
  const primaryImage = imageFor(raw, id, title);
  return {
    id, slug: String(raw.slug || id), title, categorySlug: String(raw.categorySlug || raw.category_slug || 'all'), categoryName: String(raw.categoryName || raw.category_name || 'All Collections'),
    occasions: [], isNewArrival: false, isBestSeller: false, primaryImage, startingPrice: money(priceValue, currency, explicitPriceMinor == null), availableSizes: [],
    availability: mappedVariants.some((v) => v.availability === 'IN_STOCK') || (!variants.length && Number(raw.stock || 0) > 0) ? 'IN_STOCK' : 'OUT_OF_STOCK',
    fabricTag: String(raw.fabric || ''), setSummary: String(raw.description || ''), isDemoFixture: false,
    description: String(raw.description || ''), gallery: primaryImage.url ? [primaryImage] : [], optionDefinitions: [], variants: mappedVariants,
    specifications: { fabric: String(raw.fabric || ''), craftTechnique: '', setInclusions: [], washCare: '', silhouetteNote: '', origin: 'India' }, measurements: [], relatedProductIds: [], demoFixtureNotice: '',
  };
}

export function createStorefrontBffRouter(options: StorefrontBffOptions = {}): Router {
  const router = express.Router();
  const fetchImpl = options.fetchImpl || globalThis.fetch.bind(globalThis);

  router.use(express.json({ limit: '64kb' }));

  // Standard BFF security headers, correlation ID, session cookie, and forbidden header guard
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    const correlationId = resolveCorrelationId(req, res);
    ensureSessionCookie(req, res);

    // Reject any client attempt to inject tenant/database or privileged headers
    for (const forbidden of FORBIDDEN_CLIENT_HEADERS) {
      if (req.headers[forbidden] !== undefined) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Client header "${forbidden}" is forbidden. Tenant resolution is strictly server-controlled.`,
            recoverable: false,
            correlationId,
          },
        });
        return;
      }
    }

    next();
  });

  router.get('/health', (_req, res) => {
    const status = getKalpUpstreamStatus();
    res.status(200).json({
      status: 'ok',
      service: 'gayraa-storefront-bff',
      version: 'v1',
      upstreamConfigured: status.upstreamConfigured,
      liveKalpConnected: status.liveKalpConnected,
    });
  });

  router.get('/capabilities', (_req, res) => {
    const caps = buildStorefrontCapabilities('connected');
    res.status(200).json(caps);
  });

  router.get('/config', (_req, res) => {
    res.status(200).json(GAYRAA_STOREFRONT_CONFIG);
  });

  router.get('/navigation', (_req, res) => {
    res.status(200).json(GAYRAA_NAVIGATION);
  });

  // Upstream Kalp catalog, search, product, and review endpoints
  router.get('/home', (req, res) => respondUpstreamUnavailable(req, res));
  router.get('/collections', async (req, res) => {
    const config = upstreamConfig(); if (!config?.credential) return respondUpstreamUnavailable(req, res);
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(`${config.baseUrl}/commerce/collections`, { headers: { ...upstreamHeaders(correlationId, config.credential), 'X-Tenant-Slug': config.tenantSlug } });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId);
    const rows = ((payload as Record<string, unknown>)?.collections || []) as Record<string, unknown>[];
    res.json(rows.map((row) => ({ id: String(row.id || row._id || ''), slug: String(row.slug || ''), title: String(row.name || row.title || ''), description: String(row.description || ''), kind: 'MERCHANDISING', isDemoFixture: false })));
  });
  const catalog = async (req: Request, res: Response) => {
    const config = upstreamConfig(); if (!config?.credential) return respondUpstreamUnavailable(req, res);
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const params = new URLSearchParams({ page: String(req.query.page || 1), perPage: String(req.query.pageSize || 24), status: 'active' });
    if (req.query.q) params.set('search', String(req.query.q));
    const response = await fetchImpl(`${config.baseUrl}/commerce/products?${params}`, { headers: { ...upstreamHeaders(correlationId, config.credential), 'X-Tenant-Slug': config.tenantSlug } });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId);
    const envelope = payload as Record<string, unknown>; const products = ((envelope.data || []) as Record<string, unknown>[]).map(mapProduct);
    const page = Number(envelope.page || 1), pageSize = Number(envelope.perPage || 24), total = Number(envelope.totalProducts || products.length);
    res.json({ collection: { id: String(req.params.slug || 'all'), slug: String(req.params.slug || 'all'), title: String(req.params.slug || 'All Products'), description: '', kind: req.params.slug ? 'MERCHANDISING' : 'ALL', isDemoFixture: false }, products, totalCount: total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)), facets: { sizes: [], fabrics: [], priceRanges: [] }, appliedQuery: { searchText: req.query.q, sizes: [], fabrics: [], inStockOnly: false, sort: 'FEATURED' } });
  };
  router.get('/collections/:slug', catalog);
  router.get('/search', catalog);
  router.get('/products/:slug', async (req, res) => {
    const config = upstreamConfig(); if (!config?.credential) return respondUpstreamUnavailable(req, res);
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(`${config.baseUrl}/commerce/products/slug/${encodeURIComponent(req.params.slug)}`, { headers: { ...upstreamHeaders(correlationId, config.credential), 'X-Tenant-Slug': config.tenantSlug } });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId);
    res.json(mapProduct(payload as Record<string, unknown>));
  });
  router.get('/products/:productId/reviews', (req, res) => respondUpstreamUnavailable(req, res));

  // Cart & Checkout endpoints
  router.get('/cart', (req, res) => respondUpstreamUnavailable(req, res));
  router.post('/cart/items', (req, res) => respondUpstreamUnavailable(req, res));
  router.patch('/cart/items/:lineItemId', (req, res) => respondUpstreamUnavailable(req, res));
  router.delete('/cart/items/:lineItemId', (req, res) => respondUpstreamUnavailable(req, res));
  router.post('/checkout/quote', (req, res) => respondUpstreamUnavailable(req, res));
  router.post('/orders', (req, res) => respondUpstreamUnavailable(req, res));

  // Guest Order Lookup, Support & 3-Day Exchange endpoints
  router.post('/orders/lookup', (req, res) => respondUpstreamUnavailable(req, res));
  router.post('/orders/lookup/challenges', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(`${config.baseUrl}/storefront/v1/${encodeURIComponent(config.tenantSlug)}/orders/lookup-challenges`, { method: 'POST', headers: upstreamHeaders(correlationId), body: JSON.stringify(req.body) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.status(202).json((payload as Record<string, unknown>).data);
  });
  router.post('/orders/lookup/verifications', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(`${config.baseUrl}/storefront/v1/${encodeURIComponent(config.tenantSlug)}/orders/lookup-verifications`, { method: 'POST', headers: upstreamHeaders(correlationId), body: JSON.stringify(req.body) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId);
    const data = (payload as Record<string, unknown>).data as Record<string, unknown>;
    res.setHeader('Set-Cookie', `${ORDER_PROOF_COOKIE_NAME}=${encodeURIComponent(String(data.proofToken))}; Path=/api/storefront/v1/orders; HttpOnly; SameSite=Strict; Max-Age=900${req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
    res.json({ orderId: data.orderId, expiresAt: data.expiresAt });
  });
  router.get('/orders/:orderId', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const proof = parseCookies(req.headers.cookie)[ORDER_PROOF_COOKIE_NAME]; if (!proof) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Verify the order lookup code first.', recoverable: true, correlationId: String(res.getHeader('X-Correlation-Id')) } });
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(`${config.baseUrl}/storefront/v1/${encodeURIComponent(config.tenantSlug)}/orders/${encodeURIComponent(req.params.orderId)}`, { headers: { ...upstreamHeaders(correlationId), Authorization: `Bearer ${proof}` } });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.json((payload as Record<string, unknown>).data);
  });
  router.post('/support/inquiries', (req, res) => respondUpstreamUnavailable(req, res));
  router.get('/exchanges/eligibility', (req, res) => respondUpstreamUnavailable(req, res));
  router.post('/exchanges', (req, res) => respondUpstreamUnavailable(req, res));

  // Customer OTP Session, Orders, Addresses & Saved Items endpoints
  router.get('/customer/session', (req, res) => respondUpstreamUnavailable(req, res));
  router.get('/customer/orders', (req, res) => respondUpstreamUnavailable(req, res));
  router.get('/customer/orders/:orderId', (req, res) => respondUpstreamUnavailable(req, res));
  router.get('/customer/addresses', (req, res) => respondUpstreamUnavailable(req, res));
  router.get('/customer/saved', (req, res) => respondUpstreamUnavailable(req, res));

  // Catch-all for unknown /api/storefront/v1/* endpoints
  router.use((req, res) => {
    const correlationId = String(res.getHeader('X-Correlation-Id') || '');
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: `Storefront BFF route "${req.method} ${req.originalUrl}" does not exist.`,
        recoverable: false,
        correlationId,
      },
    });
  });

  return router;
}
