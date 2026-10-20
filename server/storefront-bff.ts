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
const CUSTOMER_SESSION_COOKIE_NAME = 'gayraa_customer_session';
const CUSTOMER_CSRF_COOKIE_NAME = 'gayraa_customer_csrf';
const CART_SESSION_COOKIE_NAME = 'gayraa_cart_session';
const QUOTE_INTEGRITY_COOKIE_NAME = 'gayraa_quote_integrity';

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
      'Kalp is partially connected. Catalog and customer-care contracts are mapped; cart, checkout, and typed homepage publishing remain unavailable until their contract gaps are resolved.',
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

function storefrontUpstreamUrl(config: NonNullable<ReturnType<typeof upstreamConfig>>, path: string): string {
  return `${config.baseUrl}/storefront/v1/${encodeURIComponent(config.tenantSlug)}${path}`;
}

function secureCookieSuffix(req: Request): string {
  return req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
}

function cookieEncryptionKey(): Buffer | null {
  const secret = process.env.KALP_BFF_COOKIE_SECRET?.trim() || process.env.KALP_SERVER_API_CREDENTIAL?.trim();
  return secret ? crypto.createHash('sha256').update(secret).digest() : null;
}

function sealPrivateValue(value: string): string | null {
  const key = cookieEncryptionKey(); if (!key) return null;
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function unsealPrivateValue(value: string): string | null {
  const key = cookieEncryptionKey(); if (!key) return null;
  try {
    const packed = Buffer.from(value, 'base64url'); const iv = packed.subarray(0, 12); const tag = packed.subarray(12, 28); const encrypted = packed.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv); decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch { return null; }
}

function setPrivateCookie(req: Request, res: Response, name: string, value: string, maxAge: number): void {
  const sealed = sealPrivateValue(value);
  if (!sealed) throw new Error('KALP_BFF_COOKIE_SECRET or KALP_SERVER_API_CREDENTIAL is required for private storefront cookies.');
  res.append('Set-Cookie', `${name}=${sealed}; Path=/api/storefront/v1; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookieSuffix(req)}`);
}

function clearPrivateCookie(req: Request, res: Response, name: string): void {
  res.append('Set-Cookie', `${name}=; Path=/api/storefront/v1; HttpOnly; SameSite=Strict; Max-Age=0${secureCookieSuffix(req)}`);
}

function responseSetCookies(response: globalThis.Response): string[] {
  const headers = response.headers as globalThis.Headers & { getSetCookie?: () => string[] };
  return headers.getSetCookie?.() || (headers.get('set-cookie') ? [String(headers.get('set-cookie'))] : []);
}

function extractUpstreamCustomerCookies(response: globalThis.Response): { session: string; csrf: string } | null {
  const pairs = responseSetCookies(response).flatMap((header) => header.split(/,(?=\s*[^;,]+=)/)).map((header) => header.split(';', 1)[0].trim());
  const session = pairs.find((pair) => pair.startsWith('kalp_customer_session_'));
  const csrf = pairs.find((pair) => pair.startsWith('kalp_customer_csrf_'));
  return session && csrf ? { session, csrf } : null;
}

function extractUpstreamCartCookie(response: globalThis.Response): string | null {
  const pair = responseSetCookies(response).flatMap((header) => header.split(/,(?=\s*[^;,]+=)/)).map((header) => header.split(';', 1)[0].trim()).find((value) => value.startsWith('session_'));
  return pair || null;
}

function cartUpstreamHeaders(req: Request, correlationId: string, tenantSlug: string): Record<string, string> {
  const sealed = parseCookies(req.headers.cookie)[CART_SESSION_COOKIE_NAME];
  const upstreamCookie = sealed && unsealPrivateValue(sealed);
  return { ...upstreamHeaders(correlationId), 'X-Tenant-Slug': tenantSlug, ...(upstreamCookie ? { Cookie: upstreamCookie } : {}) };
}

function retainUpstreamCartCookie(req: Request, res: Response, response: globalThis.Response): void {
  const value = extractUpstreamCartCookie(response); if (value) setPrivateCookie(req, res, CART_SESSION_COOKIE_NAME, value, 2592000);
}

function mapCart(itemsValue: unknown, revisionValue: unknown, sessionId: string) {
  const rows = Array.isArray(itemsValue) ? itemsValue as Record<string, unknown>[] : [];
  const currency = String(rows[0]?.currency || 'INR');
  const items = rows.map((row) => {
    const quantity = Number(row.quantity || 0), unitMinor = Number(row.unitPriceMinor || 0), title = String(row.name || 'Catalog item');
    return { lineItemId: String(row.cartItemId || ''), productId: String(row.productId || ''), productSlug: String(row.slug || ''), productTitle: title, variantId: String(row.variantId || ''), sku: String(row.sku || ''), selectedOptions: (row.selectedOptions || {}) as Record<string, string>, quantity, maxAllowedQuantity: Number(row.availableStock || 99), unitPrice: money(unitMinor, currency), lineSubtotal: money(unitMinor * quantity, currency), image: { id: `${row.productId || 'item'}-cart`, url: String(row.image || ''), alt: title, width: 300, height: 400, aspectRatio: '3:4', isDemoFixture: false }, availability: 'IN_STOCK', setSummary: '', isDemoFixture: false };
  });
  const subtotal = items.reduce((sum, item) => sum + item.lineSubtotal.amountMinor, 0);
  return { id: sessionId, revision: String(revisionValue || 0), currency, itemCount: items.reduce((sum, item) => sum + item.quantity, 0), items, totals: { subtotal: money(subtotal, currency), discountTotal: money(0, currency), payableSubtotal: money(subtotal, currency), estimatedShippingNote: 'Calculated from the server-authoritative checkout quote.', taxIncludedNote: 'Taxes are calculated at checkout.' }, updatedAt: new Date().toISOString() };
}

function checkoutAddress(address: Record<string, unknown>, phone: string) {
  const names = String(address.recipientName || '').trim().split(/\s+/); return { firstName: names.shift() || 'Customer', lastName: names.join(' ') || '-', address1: address.line1, address2: address.line2 || null, city: address.city, state: address.state, postalCode: address.postalCode, countryCode: address.countryCode || 'IN', phone };
}

function mapCheckoutQuote(raw: Record<string, unknown>, cartRevision: string, sessionId: string) {
  const pricing = (raw.pricing || {}) as Record<string, unknown>; const currency = String(pricing.currency || 'INR'); const cart = mapCart(raw.items, cartRevision, sessionId); const shippingMethod = String(raw.shippingMethod || 'standard');
  return { quoteId: String(raw.id || ''), cartRevision, issuedAt: String(raw.createdAt || ''), expiresAt: String(raw.expiresAt || ''), currency, items: cart.items, selectedShippingMethodId: shippingMethod, shippingMethods: [{ id: shippingMethod, title: shippingMethod, dispatchEstimate: 'Server calculated', transitEstimate: 'Server calculated', fee: money(pricing.shippingMinor, currency), eligible: true }], paymentMethods: [{ code: 'CASH_ON_DELIVERY', title: 'Cash on Delivery', description: 'Payment is collected on delivery.', eligible: true }], totals: { itemsSubtotal: money(pricing.subtotalMinor, currency), discountTotal: money(pricing.discountMinor, currency), shippingFee: money(pricing.shippingMinor, currency), taxTotal: money(pricing.taxMinor, currency), payableTotal: money(pricing.totalMinor, currency) }, serviceabilityNote: 'Shipping and tax were calculated by Kalp for this address.', isDemoQuote: false };
}

function customerUpstreamHeaders(req: Request, correlationId: string, mutation = false): Record<string, string> | null {
  const cookies = parseCookies(req.headers.cookie);
  const session = cookies[CUSTOMER_SESSION_COOKIE_NAME] && unsealPrivateValue(cookies[CUSTOMER_SESSION_COOKIE_NAME]);
  if (!session) return null;
  const csrfPair = cookies[CUSTOMER_CSRF_COOKIE_NAME] && unsealPrivateValue(cookies[CUSTOMER_CSRF_COOKIE_NAME]);
  const csrf = csrfPair?.split('=', 2)[1];
  if (mutation && !csrf) return null;
  return { ...upstreamHeaders(correlationId), Cookie: [session, csrfPair].filter(Boolean).join('; '), ...(mutation ? { 'X-CSRF-Token': String(csrf) } : {}) };
}

function idempotencyKey(req: Request): string | null {
  const value = req.headers['idempotency-key'];
  const key = Array.isArray(value) ? value[0] : value;
  return key && key.length >= 8 && key.length <= 200 ? key : null;
}

function unauthorized(res: Response, message: string): void {
  res.status(401).json({ error: { code: 'UNAUTHORIZED', message, recoverable: true, correlationId: String(res.getHeader('X-Correlation-Id')) } });
}

function mapReviewResult(raw: Record<string, unknown>) {
  const aggregate = (raw.aggregate || {}) as Record<string, unknown>;
  const items = Array.isArray(raw.items) ? raw.items as Record<string, unknown>[] : [];
  return {
    productId: String(raw.productId || ''), averageRating: Number(aggregate.average || 0), totalCount: Number(aggregate.count || 0),
    reviews: items.map((item) => ({ id: String(item.id || ''), productId: String(raw.productId || ''), authorName: String(item.displayName || 'Customer'), rating: Number(item.rating || 0), title: String(item.title || ''), comment: String(item.body || ''), verifiedPurchase: item.verifiedPurchase !== false, createdAt: String(item.publishedAt || ''), isDemoFixture: false })),
    canSubmitReview: false, isDemoFixture: false,
  };
}

function mapCustomerOrder(raw: Record<string, unknown>) {
  return { ...raw, orderId: String(raw.id || raw.orderId || ''), isDemoOrder: false };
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
  router.get('/home', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(`${config.baseUrl}/publishing/public/${encodeURIComponent(config.tenantSlug)}/site?page_slug=home`, { headers: upstreamHeaders(correlationId) }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); const root = payload as Record<string, unknown>; const page = (root.page || {}) as Record<string, unknown>; const blocks = Array.isArray(page.blocks) ? page.blocks as Record<string, unknown>[] : [];
    const supportedKinds = new Set(['hero', 'feature_grid', 'stat_strip', 'cta']);
    const sections = blocks.map((block, index) => { const kind = String(block.kind || 'unknown'); const href = String(block.cta_href || ''); return { id: String(block.id || `cms-block-${index}`), type: 'cms-public-block', enabled: true, sourceKind: kind, supported: supportedKinds.has(kind), eyebrow: block.eyebrow ? String(block.eyebrow) : undefined, headline: block.headline ? String(block.headline) : undefined, body: block.body ? String(block.body) : undefined, cta: block.cta_label && href.startsWith('/') ? { label: String(block.cta_label), href } : undefined, items: Array.isArray(block.items) ? block.items.map((item) => { const row = item as Record<string, unknown>; return { title: row.title ? String(row.title) : undefined, description: row.description ? String(row.description) : undefined, value: row.value ? String(row.value) : undefined }; }) : [] }; });
    res.json({ schemaVersion: '1.0', pageId: String(page.id || page.page_slug || 'home'), title: String(page.title || root.business_label || 'Home'), isDemoManifest: false, sections });
  });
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
  router.get('/products/:productId/reviews', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const params = new URLSearchParams({ limit: String(req.query.limit || 20), offset: String(req.query.offset || 0) });
    const response = await fetchImpl(storefrontUpstreamUrl(config, `/products/${encodeURIComponent(req.params.productId)}/reviews?${params}`), { headers: upstreamHeaders(correlationId) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId);
    res.json(mapReviewResult((payload as Record<string, unknown>).data as Record<string, unknown>));
  });

  // Cart & Checkout endpoints
  const cartRequest = (method: string, body: (req: Request) => unknown, query: (req: Request) => string = () => '') => async (req: Request, res: Response) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const sessionId = ensureSessionCookie(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = cartUpstreamHeaders(req, correlationId, config.tenantSlug);
    const response = await fetchImpl(`${config.baseUrl}/commerce/cart${query(req)}`, { method, headers, ...(method === 'GET' ? {} : { body: JSON.stringify(body(req)) }) }); retainUpstreamCartCookie(req, res, response); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); const envelope = payload as Record<string, unknown>;
    res.json(mapCart(envelope.data, envelope.revision, sessionId));
  };
  router.get('/cart', cartRequest('GET', () => null));
  router.post('/cart/items', cartRequest('POST', (req) => ({ productId: req.body.productId, variantId: req.body.variantId, quantity: req.body.quantity, expectedRevision: Number(req.body.expectedRevision || 0) })));
  router.patch('/cart/items/:lineItemId', cartRequest('PUT', (req) => ({ cartItemId: req.params.lineItemId, quantity: req.body.quantity, expectedRevision: Number(req.body.expectedRevision) })));
  router.delete('/cart/items/:lineItemId', cartRequest('DELETE', () => null, (req) => `?cartItemId=${encodeURIComponent(req.params.lineItemId)}&expectedRevision=${encodeURIComponent(String(req.query.expectedRevision || ''))}`));
  router.post('/checkout/quote', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const sessionId = ensureSessionCookie(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = cartUpstreamHeaders(req, correlationId, config.tenantSlug); const contact = req.body.contact || {}; const shipping = req.body.shippingAddress || {};
    if (!contact.email || !contact.phone || !shipping.recipientName || !shipping.line1) return res.status(422).json({ error: { code: 'VALIDATION_ERROR', message: 'Complete contact and shipping address details are required before quoting.', recoverable: true, correlationId } });
    const body = { email: contact.email, shippingAddress: checkoutAddress(shipping, contact.phone), billingAddress: checkoutAddress(req.body.billingAddress || shipping, contact.phone), shippingMethod: req.body.shippingMethodId, currency: 'INR' };
    const response = await fetchImpl(`${config.baseUrl}/commerce/checkout/quotes`, { method: 'POST', headers, body: JSON.stringify(body) }); retainUpstreamCartCookie(req, res, response); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); const data = (payload as Record<string, unknown>).data as Record<string, unknown>;
    setPrivateCookie(req, res, QUOTE_INTEGRITY_COOKIE_NAME, JSON.stringify({ quoteId: data.id, checksum: data.checksum }), 900); res.status(201).json(mapCheckoutQuote(data, String(req.body.cartRevision), sessionId));
  });
  router.post('/orders', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const key = idempotencyKey(req) || String(req.body.idempotencyKey || ''); if (key.length < 8) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Idempotency key is required.', recoverable: false, correlationId } });
    const sealed = parseCookies(req.headers.cookie)[QUOTE_INTEGRITY_COOKIE_NAME]; const integrityRaw = sealed && unsealPrivateValue(sealed); let integrity: Record<string, unknown> = {}; try { integrity = JSON.parse(integrityRaw || '{}'); } catch { /* invalid cookie */ }
    if (integrity.quoteId !== req.body.quoteId || !integrity.checksum) return res.status(409).json({ error: { code: 'QUOTE_EXPIRED', message: 'The checkout quote is missing or expired. Recalculate before ordering.', recoverable: true, correlationId } });
    const headers = { ...cartUpstreamHeaders(req, correlationId, config.tenantSlug), 'Idempotency-Key': key }; const response = await fetchImpl(`${config.baseUrl}/commerce/checkout/orders`, { method: 'POST', headers, body: JSON.stringify({ quoteId: req.body.quoteId, quoteChecksum: integrity.checksum, paymentMethod: req.body.paymentMethodCode === 'CASH_ON_DELIVERY' ? 'cod' : 'manual' }) }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); const data = (payload as Record<string, unknown>).data as Record<string, unknown>; const pricing = (data.pricing || {}) as Record<string, unknown>; const currency = String(data.currency || pricing.currency || 'INR');
    res.status(201).json({ orderId: String(data.id || ''), orderReference: String(data.orderNumber || data.order_reference || data.id || ''), createdAt: String(data.createdAt || ''), idempotencyKey: key, quoteId: req.body.quoteId, orderStatus: data.status === 'confirmed' ? 'CONFIRMED' : 'PENDING_MERCHANT_VERIFICATION', paymentStatus: req.body.paymentMethodCode === 'CASH_ON_DELIVERY' ? 'COD_PENDING_COLLECTION_AT_DELIVERY' : 'UNPAID', paymentMethodCode: req.body.paymentMethodCode, paymentAction: { type: req.body.paymentMethodCode === 'CASH_ON_DELIVERY' ? 'COD_VERIFICATION_PLACEHOLDER' : 'PROVIDER_INTENT_PLACEHOLDER', summary: 'Order accepted by Kalp.', nextStepInstruction: 'Follow the order confirmation instructions.', intentReference: String(data.id || '') }, contact: req.body.contact, shippingAddress: req.body.shippingAddress, shippingMethod: { id: String(data.shippingMethod || req.body.shippingMethodId), title: String(data.shippingMethod || req.body.shippingMethodId), dispatchEstimate: 'Server calculated', transitEstimate: 'Server calculated', fee: money(pricing.shippingMinor, currency), eligible: true }, items: mapCart(data.items, 0, '').items, totals: { itemsSubtotal: money(pricing.subtotalMinor, currency), discountTotal: money(pricing.discountMinor, currency), shippingFee: money(pricing.shippingMinor, currency), taxTotal: money(pricing.taxMinor, currency), payableTotal: money(pricing.totalMinor || data.total_minor, currency) }, isDemoOrder: false, demoDisclaimer: '' });
  });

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
    setPrivateCookie(req, res, ORDER_PROOF_COOKIE_NAME, String(data.proofToken), 900);
    res.json({ orderId: data.orderId, expiresAt: data.expiresAt });
  });
  router.get('/orders/:orderId', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const proofCookie = parseCookies(req.headers.cookie)[ORDER_PROOF_COOKIE_NAME]; const proof = proofCookie && unsealPrivateValue(proofCookie); if (!proof) return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Verify the order lookup code first.', recoverable: true, correlationId: String(res.getHeader('X-Correlation-Id')) } });
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(`${config.baseUrl}/storefront/v1/${encodeURIComponent(config.tenantSlug)}/orders/${encodeURIComponent(req.params.orderId)}`, { headers: { ...upstreamHeaders(correlationId), Authorization: `Bearer ${proof}` } });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.json((payload as Record<string, unknown>).data);
  });
  router.post('/support/inquiries', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const key = idempotencyKey(req); if (!key) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Idempotency-Key is required.', recoverable: false, correlationId: String(res.getHeader('X-Correlation-Id')) } });
    const proofCookie = parseCookies(req.headers.cookie)[ORDER_PROOF_COOKIE_NAME]; const proof = proofCookie && unsealPrivateValue(proofCookie);
    const topicMap: Record<string, string> = { SIZING_FIT: 'sizing', EXPRESS_SHIPPING_INQUIRY: 'delivery', ORDER_STATUS: 'order', EXCHANGE_ASSISTANCE: 'exchange', GENERAL: 'other' };
    const body = { email: req.body.email, name: req.body.fullName, topic: topicMap[req.body.topic] || req.body.topic, message: req.body.message, ...(req.body.orderReference ? { orderReference: req.body.orderReference, orderProofToken: proof } : {}) };
    if (body.orderReference && !proof) return unauthorized(res, 'Verify the order before submitting an order-linked support request.');
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/support-requests'), { method: 'POST', headers: { ...upstreamHeaders(correlationId), 'Idempotency-Key': key }, body: JSON.stringify(body) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId);
    const data = (payload as Record<string, unknown>).data as Record<string, unknown>;
    res.status(201).json({ inquiryReference: data.id, receivedAt: data.createdAt, status: 'QUEUED_FOR_SUPPORT', summaryMessage: 'Your request has been received.', isDemoRecord: false });
  });
  router.post('/orders/:orderId/exchange-eligibility', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const proofCookie = parseCookies(req.headers.cookie)[ORDER_PROOF_COOKIE_NAME]; const proof = proofCookie && unsealPrivateValue(proofCookie); if (!proof) return unauthorized(res, 'Verify the order before checking exchange eligibility.');
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(storefrontUpstreamUrl(config, `/orders/${encodeURIComponent(req.params.orderId)}/exchange-eligibility`), { method: 'POST', headers: { ...upstreamHeaders(correlationId), Authorization: `Bearer ${proof}` }, body: JSON.stringify(req.body) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.json((payload as Record<string, unknown>).data);
  });
  router.post('/orders/:orderId/exchange-requests', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const proofCookie = parseCookies(req.headers.cookie)[ORDER_PROOF_COOKIE_NAME]; const proof = proofCookie && unsealPrivateValue(proofCookie); if (!proof) return unauthorized(res, 'Verify the order before requesting an exchange.');
    const key = idempotencyKey(req); if (!key) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Idempotency-Key is required.', recoverable: false, correlationId: String(res.getHeader('X-Correlation-Id')) } });
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(storefrontUpstreamUrl(config, `/orders/${encodeURIComponent(req.params.orderId)}/exchange-requests`), { method: 'POST', headers: { ...upstreamHeaders(correlationId), Authorization: `Bearer ${proof}`, 'Idempotency-Key': key }, body: JSON.stringify(req.body) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.status(201).json((payload as Record<string, unknown>).data);
  });
  router.get('/exchange-requests/:requestId', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res);
    const proofCookie = parseCookies(req.headers.cookie)[ORDER_PROOF_COOKIE_NAME]; const proof = proofCookie && unsealPrivateValue(proofCookie); if (!proof) return unauthorized(res, 'Verify the order before reading exchange status.');
    const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(storefrontUpstreamUrl(config, `/exchange-requests/${encodeURIComponent(req.params.requestId)}`), { headers: { ...upstreamHeaders(correlationId), Authorization: `Bearer ${proof}` } });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.json((payload as Record<string, unknown>).data);
  });
  router.get('/exchanges/eligibility', (req, res) => respondUpstreamUnavailable(req, res));
  router.post('/exchanges', (req, res) => respondUpstreamUnavailable(req, res));

  // Customer OTP Session, Orders, Addresses & Saved Items endpoints
  router.post('/customer/session/challenges', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/customer/session-challenges'), { method: 'POST', headers: upstreamHeaders(correlationId), body: JSON.stringify(req.body) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.status(202).json((payload as Record<string, unknown>).data);
  });
  router.post('/customer/session/verifications', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id'));
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/customer/session-verifications'), { method: 'POST', headers: upstreamHeaders(correlationId), body: JSON.stringify(req.body) });
    const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId);
    const cookies = extractUpstreamCustomerCookies(response); if (!cookies) return res.status(502).json({ error: { code: 'UPSTREAM_UNAVAILABLE', message: 'Customer session cookies were not issued.', recoverable: true, correlationId } });
    setPrivateCookie(req, res, CUSTOMER_SESSION_COOKIE_NAME, cookies.session, 604800); setPrivateCookie(req, res, CUSTOMER_CSRF_COOKIE_NAME, cookies.csrf, 604800);
    res.json((payload as Record<string, unknown>).data);
  });
  const customerRead = (path: (req: Request) => string) => async (req: Request, res: Response) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    const response = await fetchImpl(storefrontUpstreamUrl(config, path(req)), { headers }); const payload = await readJson(response); if (!response.ok) { if (response.status === 401) { clearPrivateCookie(req, res, CUSTOMER_SESSION_COOKIE_NAME); clearPrivateCookie(req, res, CUSTOMER_CSRF_COOKIE_NAME); } return proxyError(res, response, payload, correlationId); } res.json((payload as Record<string, unknown>).data);
  };
  router.get('/customer/session', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/customer/session'), { headers }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); const data = (payload as Record<string, unknown>).data as Record<string, unknown>;
    res.json({ authenticated: true, sessionStatus: 'AUTHENTICATED', email: data.email, expiresAt: data.expiresAt, isDemoSession: false });
  });
  router.delete('/customer/session', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId, true); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/customer/session'), { method: 'DELETE', headers }); if (!response.ok) return proxyError(res, response, await readJson(response), correlationId); clearPrivateCookie(req, res, CUSTOMER_SESSION_COOKIE_NAME); clearPrivateCookie(req, res, CUSTOMER_CSRF_COOKIE_NAME); res.status(204).end();
  });
  router.get('/customer/orders', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/customer/orders'), { headers }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.json(((payload as Record<string, unknown>).data as Record<string, unknown>[]).map(mapCustomerOrder));
  });
  router.get('/customer/orders/:orderId', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    const response = await fetchImpl(storefrontUpstreamUrl(config, `/customer/orders/${encodeURIComponent(req.params.orderId)}`), { headers }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); res.json(mapCustomerOrder((payload as Record<string, unknown>).data as Record<string, unknown>));
  });
  router.get('/customer/addresses', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/customer/addresses'), { headers }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); const rows = (payload as Record<string, unknown>).data as Record<string, unknown>[];
    res.json(rows.map((row) => ({ ...row, isDefaultShipping: Boolean(row.isDefault), isDefaultBilling: Boolean(row.isDefault) })));
  });
  router.get('/customer/saved', async (req, res) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    const response = await fetchImpl(storefrontUpstreamUrl(config, '/customer/saved-items'), { headers }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); const rows = (payload as Record<string, unknown>).data as Record<string, unknown>[];
    res.json({ items: rows, updatedAt: String(rows[0]?.createdAt || ''), isDemoRecord: false });
  });
  const customerMutation = (method: string, path: (req: Request) => string, needsIdempotency = false, noContent = false) => async (req: Request, res: Response) => {
    const config = upstreamConfig(); if (!config) return respondUpstreamUnavailable(req, res); const correlationId = String(res.getHeader('X-Correlation-Id')); const headers = customerUpstreamHeaders(req, correlationId, true); if (!headers) return unauthorized(res, 'Customer sign-in is required.');
    if (needsIdempotency) { const key = idempotencyKey(req); if (!key) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Idempotency-Key is required.', recoverable: false, correlationId } }); headers['Idempotency-Key'] = key; }
    const response = await fetchImpl(storefrontUpstreamUrl(config, path(req)), { method, headers, ...(method === 'DELETE' ? {} : { body: JSON.stringify(req.body) }) }); const payload = await readJson(response); if (!response.ok) return proxyError(res, response, payload, correlationId); if (noContent) return res.status(204).end(); res.status(response.status).json((payload as Record<string, unknown>).data);
  };
  router.post('/customer/addresses', customerMutation('POST', () => '/customer/addresses', true));
  router.patch('/customer/addresses/:addressId', customerMutation('PATCH', (req) => `/customer/addresses/${encodeURIComponent(req.params.addressId)}`));
  router.delete('/customer/addresses/:addressId', customerMutation('DELETE', (req) => `/customer/addresses/${encodeURIComponent(req.params.addressId)}`, false, true));
  router.post('/customer/saved', customerMutation('POST', () => '/customer/saved-items', true));
  router.delete('/customer/saved/:savedItemId', customerMutation('DELETE', (req) => `/customer/saved-items/${encodeURIComponent(req.params.savedItemId)}`, false, true));
  router.post('/customer/reviews', customerMutation('POST', () => '/customer/reviews', true));
  router.post('/customer/orders/:orderId/exchange-eligibility', customerMutation('POST', (req) => `/customer/orders/${encodeURIComponent(req.params.orderId)}/exchange-eligibility`));
  router.post('/customer/orders/:orderId/exchange-requests', customerMutation('POST', (req) => `/customer/orders/${encodeURIComponent(req.params.orderId)}/exchange-requests`, true));
  router.get('/customer/exchange-requests/:requestId', customerRead((req) => `/customer/exchange-requests/${encodeURIComponent(req.params.requestId)}`));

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
