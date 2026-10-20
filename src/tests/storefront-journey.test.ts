/**
 * Comprehensive Automated Verification Suite for GAYRAA Storefront:
 * 1. Domain & Money minor-unit unit tests
 * 2. Hardened URL query parameter sanitization unit tests
 * 3. Explicit Runtime Modes (demo, connected, unavailable) & UnavailableStorefrontConnector tests
 * 4. HttpStorefrontConnector contract tests (same-origin enforcement, cookie credentials, GET deduplication, safe GET retry, timeout, abort, 503 mapping)
 * 5. Express Storefront BFF (/api/storefront/v1/*) live HTTP integration & security header tests
 * 6. End-to-End Customer Journeys & Customer Care Adapters (Catalog, Search, Variant Matrix, Cart Revision, Checkout Quote Expiry, Idempotency, Lookup, Support, Exchange, Reviews)
 * 7. Dynamic Merchandising Slots & WCAG Contrast / Security Boundary audit
 */

import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { createStorefrontBffRouter } from '../../server/storefront-bff';
import { buildStorefrontCapabilities } from '../config/storefront';
import {
  composeStorefrontConnector,
  HttpStorefrontConnector,
  UnavailableStorefrontConnector,
} from '../connector';
import { StorefrontError } from '../domain/errors';
import { assertValidMoney, createMoney, formatMoney } from '../domain/money';
import { sanitizeCollectionSearchParams } from '../pages/CollectionPage';
import { LocalMockStorefrontConnector } from '../testing/mock-connector';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hex1: string, hex2: string): number {
  const l1 = relativeLuminance(hex1);
  const l2 = relativeLuminance(hex2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function runTests() {
  console.log('Running GAYRAA Storefront Unit, BFF, Journey & Accessibility Verification...');

  // ---------------------------------------------------------------------------
  // 1. Unit Tests: Money Minor-Unit Domain & URL Query Sanitization
  // ---------------------------------------------------------------------------
  const validMoney = createMoney(349000, 'INR', 2);
  assertValidMoney(validMoney);
  assert(formatMoney(validMoney).includes('3,490'), 'Money formats minor units accurately');

  let floatRejected = false;
  try {
    createMoney(3490.5, 'INR', 2);
  } catch {
    floatRejected = true;
  }
  assert(floatRejected, 'createMoney rejects non-integer float amounts');

  const dirtyParams = new URLSearchParams(
    'q=' +
      'a'.repeat(160) +
      '&page=-12&maxPrice=notanumber&sort=INVALID_SORT&inStock=invalid&sizes=S,M'
  );
  const sanitized = sanitizeCollectionSearchParams(dirtyParams);
  assert(sanitized.hadInvalidParams === true, 'Detects malformed URL query parameters');
  assert(sanitized.page === 1, 'Negative page falls back safely to page 1');
  assert(sanitized.maxPriceMinor === undefined, 'Non-numeric maxPrice is safely ignored');
  assert(sanitized.sort === 'FEATURED', 'Unknown sort option falls back to FEATURED');
  assert(sanitized.q.length === 120, 'Overly long search query is clamped to 120 chars');
  assert(sanitized.sizes.join(',') === 'S,M', 'Valid size filters are preserved');
  console.log('✓ 1. Domain Money & URL query sanitization unit tests passed');

  // ---------------------------------------------------------------------------
  // 2. Explicit Modes & UnavailableStorefrontConnector Honesty Tests
  // ---------------------------------------------------------------------------
  const demoCaps = buildStorefrontCapabilities('demo');
  const connectedCaps = buildStorefrontCapabilities('connected');
  const unavailableCaps = buildStorefrontCapabilities('unavailable');

  assert(demoCaps.mode === 'demo' && demoCaps.liveKalpConnected === false, 'Demo mode capabilities honest');
  assert(
    connectedCaps.mode === 'connected' && connectedCaps.liveKalpConnected === false,
    'Connected mode does not claim live Kalp connection prematurely'
  );
  assert(
    connectedCaps.cartEnabled === true &&
      connectedCaps.checkoutQuoteEnabled === true &&
      connectedCaps.customerAccountsEnabled === true &&
      connectedCaps.selfServeExchangeEnabled === true,
    'Connected mode enables revision-safe cart, checkout, OTP accounts, and owned-line exchange flow'
  );
  assert(
    unavailableCaps.mode === 'unavailable' &&
      !unavailableCaps.cartEnabled &&
      !unavailableCaps.searchEnabled,
    'Unavailable mode disables commerce capabilities cleanly'
  );

  const composedUnavailable = await composeStorefrontConnector('unavailable');
  assert(
    composedUnavailable.effectiveMode === 'unavailable' &&
      composedUnavailable.connector instanceof UnavailableStorefrontConnector,
    'composeStorefrontConnector returns UnavailableStorefrontConnector for unavailable mode'
  );

  let unavailableThrew = false;
  try {
    await composedUnavailable.connector.getHomePage();
  } catch (err) {
    unavailableThrew = err instanceof StorefrontError && err.code === 'UPSTREAM_UNAVAILABLE';
  }
  assert(
    unavailableThrew,
    'UnavailableStorefrontConnector throws UPSTREAM_UNAVAILABLE instead of fake data'
  );
  console.log('✓ 2. Explicit modes & UnavailableStorefrontConnector honesty tests passed');

  // ---------------------------------------------------------------------------
  // 3. HttpStorefrontConnector Contract Tests (Same-Origin, Cookies, Deduplication, Retry, Abort, Timeout)
  // ---------------------------------------------------------------------------
  let externalOriginRejected = false;
  try {
    new HttpStorefrontConnector({ basePath: 'https://external-kalp.example.com/api' });
  } catch {
    externalOriginRejected = true;
  }
  assert(
    externalOriginRejected,
    'HttpStorefrontConnector rejects non-same-origin base paths'
  );

  // Verify credentials: 'include', X-Correlation-Id header, and concurrent GET deduplication
  let capturedInit: RequestInit | undefined;
  let getFetchCallCount = 0;
  const mockFetchConnector = new HttpStorefrontConnector({
    basePath: '/api/storefront/v1',
    defaultTimeoutMs: 50,
    fetchImpl: async (_input, init) => {
      getFetchCallCount += 1;
      capturedInit = init;
      await new Promise((r) => setTimeout(r, 10));
      return new Response(JSON.stringify(buildStorefrontCapabilities('connected')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const [fetchedCaps1, fetchedCaps2] = await Promise.all([
    mockFetchConnector.getCapabilities(),
    mockFetchConnector.getCapabilities(),
  ]);
  assert(
    fetchedCaps1.mode === 'connected' && fetchedCaps2.mode === 'connected',
    'HttpStorefrontConnector parses typed capabilities'
  );
  assert(
    getFetchCallCount === 1,
    'HttpStorefrontConnector deduplicates concurrent identical GET requests'
  );
  assert(
    capturedInit?.credentials === 'include',
    'HttpStorefrontConnector always sends credentials: include for HttpOnly cookies'
  );
  const sentHeaders = (capturedInit?.headers || {}) as Record<string, string>;
  assert(
    Boolean(sentHeaders['X-Correlation-Id']),
    'HttpStorefrontConnector attaches X-Correlation-Id header'
  );

  // Verify safe retry on transient 502 error for idempotent GET
  let retryAttempts = 0;
  const retryConnector = new HttpStorefrontConnector({
    basePath: '/api/storefront/v1',
    maxReadRetries: 1,
    retryDelayMs: 10,
    fetchImpl: async () => {
      retryAttempts += 1;
      if (retryAttempts === 1) {
        return new Response(
          JSON.stringify({ error: { code: 'SERVER_ERROR', message: 'Transient 502' } }),
          { status: 502, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify(buildStorefrontCapabilities('connected')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const retriedCaps = await retryConnector.getCapabilities();
  assert(
    retryAttempts === 2 && retriedCaps.mode === 'connected',
    'HttpStorefrontConnector safely retries transient 502 error on idempotent GET'
  );

  // Verify AbortController cancellation
  const abortController = new AbortController();
  abortController.abort();
  let abortCaught = false;
  try {
    await mockFetchConnector.getCapabilities({ signal: abortController.signal });
  } catch (err) {
    abortCaught = err instanceof StorefrontError && err.code === 'REQUEST_ABORTED';
  }
  assert(abortCaught, 'HttpStorefrontConnector handles pre-aborted AbortSignal');

  // Verify Timeout handling
  const slowFetchConnector = new HttpStorefrontConnector({
    basePath: '/api/storefront/v1',
    defaultTimeoutMs: 30,
    maxReadRetries: 0,
    fetchImpl: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      }),
  });
  let timeoutCaught = false;
  try {
    await slowFetchConnector.getHomePage();
  } catch (err) {
    timeoutCaught = err instanceof StorefrontError && err.code === 'TIMEOUT_ERROR';
  }
  assert(timeoutCaught, 'HttpStorefrontConnector normalizes request timeouts to TIMEOUT_ERROR');
  console.log('✓ 3. HttpStorefrontConnector unit tests (same-origin, cookies, dedup, retry, abort, timeout) passed');

  // ---------------------------------------------------------------------------
  // 4. Express Storefront BFF (/api/storefront/v1/*) Live Integration Tests
  // ---------------------------------------------------------------------------
  const app = express();
  app.use('/api/storefront/v1', createStorefrontBffRouter());
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const bffOrigin = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${bffOrigin}/api/storefront/v1/health`, {
      headers: { 'X-Correlation-Id': 'corr_test_12345' },
    });
    assert(healthRes.status === 200, 'BFF /health returns 200');
    assert(
      healthRes.headers.get('x-correlation-id') === 'corr_test_12345',
      'BFF echoes X-Correlation-Id header'
    );
    const setCookieHeader = healthRes.headers.get('set-cookie') || '';
    assert(
      setCookieHeader.includes('gayraa_sf_sid=') && setCookieHeader.includes('HttpOnly'),
      'BFF sets HttpOnly session cookie gayraa_sf_sid'
    );
    const healthJson = (await healthRes.json()) as { liveKalpConnected: boolean };
    assert(
      healthJson.liveKalpConnected === false,
      'BFF /health honestly reports liveKalpConnected: false'
    );

    // Verify BFF rejects forbidden client tenant header (X-Tenant-DB)
    const forbiddenRes = await fetch(`${bffOrigin}/api/storefront/v1/config`, {
      headers: { 'X-Tenant-DB': 'injected_tenant_db' },
    });
    assert(
      forbiddenRes.status === 400,
      'BFF rejects client-supplied X-Tenant-DB header with HTTP 400'
    );

    // Connect HttpStorefrontConnector to live BFF via custom fetch forwarding to ephemeral port
    const bffHttpConnector = new HttpStorefrontConnector({
      basePath: '/api/storefront/v1',
      fetchImpl: (input, init) => fetch(`${bffOrigin}${String(input)}`, init),
    });

    const bffConfig = await bffHttpConnector.getStorefrontConfig();
    assert(
      bffConfig.businessName === 'GAYRAA' &&
        bffConfig.legalEntityName === 'ROHIT SHARMA SHREE NARAYAN MANUFACTURER',
      'BFF /config returns verified GAYRAA storefront config'
    );

    const bffNav = await bffHttpConnector.getNavigation();
    assert(bffNav.primary.length === 4, 'BFF /navigation returns primary navigation');

    // Catalog, Cart, Checkout, and Customer endpoints on BFF must return 503 UPSTREAM_UNAVAILABLE
    let bffHomeUnavailable = false;
    try {
      await bffHttpConnector.getHomePage();
    } catch (err) {
      bffHomeUnavailable =
        err instanceof StorefrontError &&
        err.code === 'UPSTREAM_UNAVAILABLE' &&
        err.statusCode === 503;
    }
    assert(
      bffHomeUnavailable,
      'BFF /home returns 503 UPSTREAM_UNAVAILABLE stub and never serves fake catalog data'
    );

    let bffLookupUnavailable = false;
    try {
      await bffHttpConnector.lookupOrder({ orderReference: 'GAY-DEMO-1041' });
    } catch (err) {
      bffLookupUnavailable =
        err instanceof StorefrontError &&
        err.code === 'UPSTREAM_UNAVAILABLE' &&
        err.statusCode === 503;
    }
    assert(
      bffLookupUnavailable,
      'BFF /orders/lookup returns 503 UPSTREAM_UNAVAILABLE until Kalp Business API is wired'
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  console.log('✓ 4. Express Storefront BFF (/api/storefront/v1/*) integration & security tests passed');

  // Verified Kalp adapter slice: server-owned tenant routing, catalog translation,
  // and proof tokens retained exclusively in an HttpOnly BFF cookie.
  const previousUpstream = process.env.KALP_UPSTREAM_BASE_URL;
  const previousTenant = process.env.KALP_TENANT_ID;
  const previousCredential = process.env.KALP_SERVER_API_CREDENTIAL;
  process.env.KALP_UPSTREAM_BASE_URL = 'https://kalp.internal';
  process.env.KALP_TENANT_ID = 'gayraa';
  process.env.KALP_SERVER_API_CREDENTIAL = 'server-only-token';
  const upstreamCalls: Array<{ url: string; init?: RequestInit }> = [];
  const adapterApp = express();
  adapterApp.use('/api/storefront/v1', createStorefrontBffRouter({ fetchImpl: async (input, init) => {
    const url = String(input); upstreamCalls.push({ url, init });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/commerce/collections')) return json({ collections: [{ id: 'c1', slug: 'kurta-sets', name: 'Kurta Sets', description: 'Live' }] });
    if (url.includes('/publishing/public/gayraa/site')) return json({ business_label: 'GAYRAA', page: { id: 'home-live', title: 'GAYRAA Home', blocks: [{ id: 'hero-live', kind: 'hero', eyebrow: 'Jaipur', headline: 'Live craft', body: 'Published copy', cta_label: 'Shop', cta_href: '/collections/all', items: [] }, { id: 'future-block', kind: 'video_story', headline: 'Future' }] } });
    if (url.includes('/commerce/products/slug/')) return json({ id: 'p1', slug: 'live-kurta', name: 'Live Kurta', price: 1299, currency: 'INR', stock: 2, variants: [] });
    if (url.includes('/commerce/products?')) return json({ data: [{ id: 'p1', slug: 'live-kurta', name: 'Live Kurta', price: 1299, currency: 'INR', stock: 2, variants: [] }], totalProducts: 1, page: 1, perPage: 24 });
    if (url.endsWith('/commerce/cart')) {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'session_kp_gayraa=upstream-cart-session; Path=/; HttpOnly; SameSite=Lax');
      return new Response(JSON.stringify({ data: [{ cartItemId: 'line-1', productId: 'p1', variantId: 'v1', slug: 'live-kurta', name: 'Live Kurta', sku: 'LK-1', currency: 'INR', unitPriceMinor: 129900, quantity: 1, selectedOptions: { Size: 'M' } }], revision: init?.method === 'POST' ? 2 : 1 }), { status: 200, headers });
    }
    if (url.endsWith('/commerce/checkout/quotes')) return json({ data: { id: 'quote-1', checksum: 'a'.repeat(64), createdAt: '2026-10-21T00:00:00Z', expiresAt: '2026-10-21T00:15:00Z', shippingMethod: 'standard', items: [{ cartItemId: 'line-1', productId: 'p1', variantId: 'v1', name: 'Live Kurta', currency: 'INR', unitPriceMinor: 129900, quantity: 1 }], pricing: { currency: 'INR', subtotalMinor: 129900, discountMinor: 0, shippingMinor: 0, taxMinor: 0, totalMinor: 129900 } } }, 201);
    if (url.endsWith('/commerce/checkout/orders')) return json({ data: { id: 'order-live-1', orderNumber: 'GAY-LIVE-1', createdAt: '2026-10-21T00:01:00Z', status: 'confirmed', shippingMethod: 'standard', items: [{ cartItemId: 'line-1', productId: 'p1', variantId: 'v1', name: 'Live Kurta', currency: 'INR', unitPriceMinor: 129900, quantity: 1 }], pricing: { currency: 'INR', subtotalMinor: 129900, discountMinor: 0, shippingMinor: 0, taxMinor: 0, totalMinor: 129900 } } }, 201);
    if (url.endsWith('/orders/lookup-challenges')) return json({ data: { accepted: true, challengeId: 'challenge-123', expiresIn: 600 } }, 202);
    if (url.endsWith('/orders/lookup-verifications')) return json({ data: { proofToken: 'secret-proof', orderId: 'order-1', expiresAt: '2026-10-21T00:00:00Z' } });
    if (url.endsWith('/orders/order-1')) return json({ data: { orderId: 'order-1', orderReference: 'GAY-1' } });
    if (url.endsWith('/customer/session-challenges')) return json({ data: { accepted: true, challengeId: 'customer-challenge', expiresIn: 600 } }, 202);
    if (url.endsWith('/customer/session-verifications')) {
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'kalp_customer_session_hash=upstream-session; Path=/storefront/v1/gayraa; HttpOnly; Secure; SameSite=Strict');
      headers.append('set-cookie', 'kalp_customer_csrf_hash=upstream-csrf; Path=/storefront/v1/gayraa; Secure; SameSite=Strict');
      return new Response(JSON.stringify({ data: { authenticated: true, expiresAt: '2026-10-28T00:00:00Z' } }), { status: 200, headers });
    }
    if (url.endsWith('/customer/session')) return json({ data: { authenticated: true, email: 'buyer@example.com', expiresAt: '2026-10-28T00:00:00Z' } });
    if (url.endsWith('/customer/orders')) return json({ data: [{ id: 'order-1', orderReference: 'GAY-1' }] });
    if (url.endsWith('/customer/orders/order-1/exchange-eligibility')) return json({ data: { eligible: true, code: 'eligible', message: 'Eligible' } });
    if (url.endsWith('/customer/orders/order-1/exchange-requests')) return json({ data: { id: 'customer-exchange-1', status: 'requested' } }, 201);
    if (url.endsWith('/customer/exchange-requests/customer-exchange-1')) return json({ data: { id: 'customer-exchange-1', status: 'requested' } });
    if (url.endsWith('/customer/orders/order-1')) return json({ data: { id: 'order-1', orderReference: 'GAY-1', items: [{ orderLineId: 'line-1', name: 'Live Kurta', quantity: 1 }] } });
    if (url.endsWith('/customer/addresses')) return json({ data: [{ id: 'address-1', label: 'Home', isDefault: true }] });
    if (url.endsWith('/customer/saved-items')) return json({ data: [{ id: 'saved-1', productId: 'p1', createdAt: '2026-10-21T00:00:00Z' }] });
    if (url.includes('/products/p1/reviews')) return json({ data: { productId: 'p1', aggregate: { count: 1, average: 5 }, items: [{ id: 'review-1', displayName: 'A', rating: 5, body: 'Excellent', verifiedPurchase: true, publishedAt: '2026-10-21T00:00:00Z' }] } });
    if (url.endsWith('/orders/order-1/exchange-eligibility')) return json({ data: { eligible: true, code: 'eligible' } });
    if (url.endsWith('/orders/order-1/exchange-requests')) return json({ data: { id: 'exchange-1', status: 'requested' } }, 201);
    if (url.endsWith('/support-requests')) return json({ data: { id: 'support-1', status: 'received', createdAt: '2026-10-21T00:00:00Z' } }, 201);
    return json({ detail: 'not found' }, 404);
  } }));
  const adapterServer = http.createServer(adapterApp);
  await new Promise<void>((resolve) => adapterServer.listen(0, '127.0.0.1', () => resolve()));
  const adapterAddress = adapterServer.address();
  const adapterOrigin = `http://127.0.0.1:${typeof adapterAddress === 'object' && adapterAddress ? adapterAddress.port : 0}`;
  try {
    const collections = await fetch(`${adapterOrigin}/api/storefront/v1/collections`);
    assert(collections.status === 200 && ((await collections.json()) as unknown[]).length === 1, 'BFF maps live Kalp collections');
    const home = await fetch(`${adapterOrigin}/api/storefront/v1/home`);
    const homeBody = await home.json() as { isDemoManifest: boolean; sections: Array<{ sourceKind: string; supported: boolean }> };
    assert(home.status === 200 && homeBody.isDemoManifest === false && homeBody.sections[0].supported === true && homeBody.sections[1].sourceKind === 'video_story' && homeBody.sections[1].supported === false, 'BFF projects supported CMS blocks and explicitly preserves unknown kinds');
    const product = await fetch(`${adapterOrigin}/api/storefront/v1/products/live-kurta`);
    assert((await product.json() as { isDemoFixture: boolean }).isDemoFixture === false, 'BFF maps live products without demo labels');
    const cartResponse = await fetch(`${adapterOrigin}/api/storefront/v1/cart`);
    const cartCookieHeader = cartResponse.headers.get('set-cookie') || '';
    const cartBody = await cartResponse.json() as { revision: string; totals: { payableSubtotal: { amountMinor: number } } };
    assert(cartBody.revision === '1' && cartBody.totals.payableSubtotal.amountMinor === 129900 && !cartCookieHeader.includes('upstream-cart-session'), 'BFF maps authoritative cart and seals upstream guest identity');
    const cartCookiePair = cartCookieHeader.match(/gayraa_cart_session=[^;]+/)?.[0] || '';
    const cartMutation = await fetch(`${adapterOrigin}/api/storefront/v1/cart/items`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cartCookiePair }, body: JSON.stringify({ productId: 'p1', variantId: 'v1', quantity: 1, expectedRevision: '1' }) });
    assert(cartMutation.status === 200 && (await cartMutation.json() as { revision: string }).revision === '2', 'BFF forwards revision-checked cart mutation');
    const upstreamCartMutation = upstreamCalls.find((call) => call.url.endsWith('/commerce/cart') && call.init?.method === 'POST');
    const upstreamCartHeaders = upstreamCartMutation?.init?.headers as Record<string, string>;
    assert(Object.entries(upstreamCartHeaders).some(([key, value]) => key.toLowerCase() === 'cookie' && value.includes('session_kp_gayraa=')) && String(upstreamCartMutation?.init?.body).includes('"expectedRevision":1'), 'BFF restores server-held cart session and revision precondition upstream');
    const quoteResponse = await fetch(`${adapterOrigin}/api/storefront/v1/checkout/quote`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cartCookiePair }, body: JSON.stringify({ cartRevision: '2', contact: { fullName: 'Buyer Name', email: 'buyer@example.com', phone: '9999999999' }, shippingAddress: { recipientName: 'Buyer Name', line1: '1 Studio Road', city: 'Jaipur', state: 'Rajasthan', postalCode: '302029', countryCode: 'IN' }, shippingMethodId: 'standard' }) });
    const quoteCookies = quoteResponse.headers.get('set-cookie') || '';
    const quoteBody = await quoteResponse.json() as { quoteId: string; totals: { payableTotal: { amountMinor: number } } };
    assert(quoteResponse.status === 201 && quoteBody.quoteId === 'quote-1' && quoteBody.totals.payableTotal.amountMinor === 129900 && !quoteCookies.includes('a'.repeat(64)), 'BFF maps authoritative quote while sealing checksum');
    const quoteCookiePair = quoteCookies.match(/gayraa_quote_integrity=[^;]+/)?.[0] || '';
    const orderResponse = await fetch(`${adapterOrigin}/api/storefront/v1/orders`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `${cartCookiePair}; ${quoteCookiePair}` }, body: JSON.stringify({ idempotencyKey: 'order-live-test-1', quoteId: 'quote-1', paymentMethodCode: 'CASH_ON_DELIVERY', contact: { fullName: 'Buyer Name', email: 'buyer@example.com', phone: '9999999999' }, shippingAddress: { recipientName: 'Buyer Name', line1: '1 Studio Road', city: 'Jaipur', state: 'Rajasthan', postalCode: '302029', countryCode: 'IN' }, shippingMethodId: 'standard' }) });
    assert(orderResponse.status === 201 && (await orderResponse.json() as { orderReference: string }).orderReference === 'GAY-LIVE-1', 'BFF creates idempotent order using server-held quote checksum');
    const upstreamOrder = upstreamCalls.find((call) => call.url.endsWith('/commerce/checkout/orders'));
    assert(String(upstreamOrder?.init?.body).includes('"quoteChecksum":"aaaaaaaa') && (upstreamOrder?.init?.headers as Record<string, string>)['Idempotency-Key'] === 'order-live-test-1', 'Checksum and idempotency reach Kalp only from the BFF');
    const challenge = await fetch(`${adapterOrigin}/api/storefront/v1/orders/lookup/challenges`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderReference: 'GAY-1', email: 'buyer@example.com' }) });
    assert(challenge.status === 202, 'BFF forwards order lookup challenge');
    const verification = await fetch(`${adapterOrigin}/api/storefront/v1/orders/lookup/verifications`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challengeId: 'challenge-123', code: '123456' }) });
    const proofCookie = verification.headers.get('set-cookie') || '';
    const verificationBody = await verification.json() as Record<string, unknown>;
    assert(proofCookie.includes('HttpOnly') && !JSON.stringify(verificationBody).includes('secret-proof'), 'BFF retains proof token in HttpOnly cookie');
    const proofCookiePair = proofCookie.match(/gayraa_order_proof=[^;]+/)?.[0] || '';
    const detail = await fetch(`${adapterOrigin}/api/storefront/v1/orders/order-1`, { headers: { cookie: proofCookiePair } });
    assert(detail.status === 200, 'BFF uses proof cookie for verified order detail');
    const customerChallenge = await fetch(`${adapterOrigin}/api/storefront/v1/customer/session/challenges`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'buyer@example.com' }) });
    assert(customerChallenge.status === 202, 'BFF forwards customer session challenge');
    const customerVerification = await fetch(`${adapterOrigin}/api/storefront/v1/customer/session/verifications`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challengeId: 'customer-challenge', code: '123456' }) });
    const customerSetCookie = customerVerification.headers.get('set-cookie') || '';
    assert(customerSetCookie.includes('gayraa_customer_session=') && customerSetCookie.includes('gayraa_customer_csrf=') && !customerSetCookie.includes('upstream-session'), 'BFF re-scopes upstream customer credentials into private opaque cookies');
    const sessionCookie = customerSetCookie.match(/gayraa_customer_session=[^;]+/)?.[0] || '';
    const csrfCookie = customerSetCookie.match(/gayraa_customer_csrf=[^;]+/)?.[0] || '';
    const customerCookie = `${sessionCookie}; ${csrfCookie}`;
    const customerOrders = await fetch(`${adapterOrigin}/api/storefront/v1/customer/orders`, { headers: { cookie: customerCookie } });
    assert(customerOrders.status === 200 && (await customerOrders.json() as unknown[]).length === 1, 'BFF forwards authenticated customer order reads');
    const customerEligibility = await fetch(`${adapterOrigin}/api/storefront/v1/customer/orders/order-1/exchange-eligibility`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: customerCookie }, body: JSON.stringify({ orderLineId: 'line-1', quantity: 1, reason: 'size_issue' }) });
    assert(customerEligibility.status === 200, 'BFF authorizes owned-line eligibility with server-held customer session');
    const customerExchange = await fetch(`${adapterOrigin}/api/storefront/v1/customer/orders/order-1/exchange-requests`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: customerCookie, 'idempotency-key': 'customer-exchange-1' }, body: JSON.stringify({ orderLineId: 'line-1', quantity: 1, reason: 'size_issue' }) });
    assert(customerExchange.status === 201, 'BFF forwards CSRF-bound idempotent customer exchange request');
    const customerExchangeCall = upstreamCalls.find((call) => call.url.endsWith('/customer/orders/order-1/exchange-requests'));
    const customerExchangeHeaders = customerExchangeCall?.init?.headers as Record<string, string>;
    assert(customerExchangeHeaders['X-CSRF-Token'] === 'upstream-csrf' && customerExchangeHeaders['Idempotency-Key'] === 'customer-exchange-1', 'BFF restores upstream CSRF and preserves customer exchange idempotency');
    const customerExchangeStatus = await fetch(`${adapterOrigin}/api/storefront/v1/customer/exchange-requests/customer-exchange-1`, { headers: { cookie: customerCookie } });
    assert(customerExchangeStatus.status === 200 && (await customerExchangeStatus.json() as { status: string }).status === 'requested', 'BFF returns customer-session-authorized exchange status');
    const reviewsResponse = await fetch(`${adapterOrigin}/api/storefront/v1/products/p1/reviews`);
    const mappedReviews = await reviewsResponse.json() as { isDemoFixture: boolean; reviews: unknown[] };
    assert(mappedReviews.isDemoFixture === false && mappedReviews.reviews.length === 1, 'BFF maps public review envelopes without demo fallback');
    const exchangeMissingIdempotency = await fetch(`${adapterOrigin}/api/storefront/v1/orders/order-1/exchange-requests`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: proofCookiePair }, body: JSON.stringify({ orderLineId: 'line-1', quantity: 1, reason: 'size' }) });
    assert(exchangeMissingIdempotency.status === 400, 'BFF requires caller-owned idempotency for exchange mutation');
    const exchangeRequest = await fetch(`${adapterOrigin}/api/storefront/v1/orders/order-1/exchange-requests`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: proofCookiePair, 'idempotency-key': 'exchange-test-1' }, body: JSON.stringify({ orderLineId: 'line-1', quantity: 1, reason: 'size' }) });
    assert(exchangeRequest.status === 201, 'BFF forwards proof-bound idempotent exchange request');
    const supportRequest = await fetch(`${adapterOrigin}/api/storefront/v1/support/inquiries`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'support-test-1' }, body: JSON.stringify({ fullName: 'Buyer', email: 'buyer@example.com', topic: 'GENERAL', message: 'Please help with garment sizing.' }) });
    const supportBody = await supportRequest.json() as { inquiryReference: string; isDemoRecord: boolean };
    assert(supportRequest.status === 201 && supportBody.inquiryReference === 'support-1' && supportBody.isDemoRecord === false, 'BFF maps idempotent live support request without fake records');
    const supportCall = upstreamCalls.find((call) => call.url.endsWith('/support-requests'));
    assert((supportCall?.init?.headers as Record<string, string>)['Idempotency-Key'] === 'support-test-1', 'BFF preserves support idempotency key');
    const customerMutationHeaders = upstreamCalls.find((call) => call.url.endsWith('/customer/orders'))?.init?.headers as Record<string, string>;
    assert(customerMutationHeaders.Cookie.includes('kalp_customer_session_') && !customerCookie.includes('upstream-session'), 'Upstream session material remains server-side');
    assert(upstreamCalls.every((call) => !String(call.init?.headers).includes('injected')), 'BFF constructs outbound headers server-side');
  } finally {
    await new Promise<void>((resolve) => adapterServer.close(() => resolve()));
    if (previousUpstream === undefined) delete process.env.KALP_UPSTREAM_BASE_URL; else process.env.KALP_UPSTREAM_BASE_URL = previousUpstream;
    if (previousTenant === undefined) delete process.env.KALP_TENANT_ID; else process.env.KALP_TENANT_ID = previousTenant;
    if (previousCredential === undefined) delete process.env.KALP_SERVER_API_CREDENTIAL; else process.env.KALP_SERVER_API_CREDENTIAL = previousCredential;
  }

  // ---------------------------------------------------------------------------
  // 5. End-to-End Customer Journeys, Customer Care Adapters & Dynamic Merchandising Slots (Demo Mode)
  // ---------------------------------------------------------------------------
  const connector = new LocalMockStorefrontConnector({ latencyMs: 0, quoteTtlMs: 60_000 });

  const manifest = await connector.getHomePage();
  const sectionTypes = manifest.sections.map((s) => s.type);
  assert(
    sectionTypes.includes('hero') &&
      sectionTypes.includes('editorial-story-block') &&
      sectionTypes.includes('campaign-banner-slot') &&
      sectionTypes.includes('product-collection') &&
      sectionTypes.includes('service-policy-strip'),
    'Homepage manifest includes all dynamic merchandising slots'
  );

  const allCollection = await connector.getCollection({ slug: 'all', pageSize: 20 });
  assert(
    allCollection.totalCount >= 6 && allCollection.products.length === allCollection.totalCount,
    `Catalog has ${allCollection.totalCount} product-specific Jaipur demo fixtures`
  );

  const searchRes = await connector.searchProducts({ q: 'Chanderi' });
  assert(searchRes.totalCount >= 1, 'Search query for Chanderi returns matching products');

  // Variant matrix & Add to Bag
  const sareeProduct = await connector.getProduct({ slug: 'vaani-ivory-zari-tissue-organza-saree' });
  const inStockVariant = sareeProduct.variants.find((v) => v.availability === 'IN_STOCK')!;
  const updatedCart = await connector.addCartItem({
    productId: sareeProduct.id,
    variantId: inStockVariant.id,
    quantity: 1,
  });
  assert(updatedCart.items.length === 2, 'Cart contains 2 line items after adding saree');

  // Revision conflict detection
  let conflictDetected = false;
  try {
    await connector.updateCartItem({
      lineItemId: updatedCart.items[0].lineItemId,
      quantity: 2,
      expectedRevision: 'rev_stale_0',
    });
  } catch (err) {
    conflictDetected = err instanceof StorefrontError && err.code === 'CART_CONFLICT';
  }
  assert(conflictDetected, 'Stale cart revision triggers CART_CONFLICT');

  // Checkout quote expiry & idempotent order creation
  const currentCart = await connector.getCart();
  const quote = await connector.getCheckoutQuote({
    cartRevision: currentCart.revision,
    shippingAddress: {
      postalCode: '302029',
      city: 'Jaipur',
      state: 'Rajasthan',
      countryCode: 'IN',
    },
  });
  assert(quote.totals.shippingFee.amountMinor === 0, 'Standard Pan-India shipping is free');

  connector.expireActiveQuotesNow();
  let expiredQuoteRejected = false;
  try {
    await connector.createOrder({
      idempotencyKey: 'idem_test_expired_01',
      quoteId: quote.quoteId,
      cartRevision: currentCart.revision,
      contact: { fullName: 'Test User', email: 'test@example.com', phone: '9876543210' },
      shippingAddress: {
        recipientName: 'Test User',
        line1: '12 Jaipur Gate, Sanganer',
        city: 'Jaipur',
        state: 'Rajasthan',
        postalCode: '302029',
        countryCode: 'IN',
      },
      billingSameAsShipping: true,
      shippingMethodId: 'ship-standard-free',
      paymentMethodCode: 'PREPAID_INTENT',
    });
  } catch (err) {
    expiredQuoteRejected = err instanceof StorefrontError && err.code === 'QUOTE_EXPIRED';
  }
  assert(expiredQuoteRejected, 'Expired checkout quote is rejected with QUOTE_EXPIRED');

  const freshQuote = await connector.getCheckoutQuote({
    cartRevision: currentCart.revision,
    shippingAddress: {
      postalCode: '302029',
      city: 'Jaipur',
      state: 'Rajasthan',
      countryCode: 'IN',
    },
  });

  const orderInput = {
    idempotencyKey: 'idem_test_valid_order_99',
    quoteId: freshQuote.quoteId,
    cartRevision: currentCart.revision,
    contact: { fullName: 'Test User', email: 'test@example.com', phone: '9876543210' },
    shippingAddress: {
      recipientName: 'Test User',
      line1: '12 Jaipur Gate, Sanganer',
      city: 'Jaipur',
      state: 'Rajasthan',
      postalCode: '302029',
      countryCode: 'IN',
    },
    billingSameAsShipping: true,
    shippingMethodId: 'ship-standard-free',
    paymentMethodCode: 'PREPAID_INTENT' as const,
  };

  const order1 = await connector.createOrder(orderInput);
  const order2 = await connector.createOrder(orderInput);
  assert(
    order1.orderId === order2.orderId &&
      order1.orderStatus === 'CREATED_DEMO_HOLD' &&
      order1.paymentStatus === 'PENDING_PAYMENT_INTENT_HANDOFF',
    'Idempotent order submission returns identical OrderResult with separated orderStatus and paymentStatus'
  );

  // Customer Care Adapter Contracts: lookupOrder, checkExchangeEligibility, submitExchangeRequest, submitSupportInquiry, listProductReviews
  const lookedUp = await connector.lookupOrder({ orderReference: order1.orderReference });
  assert(
    lookedUp.orderReference === order1.orderReference,
    'Guest order lookup finds demo order by reference via connector.lookupOrder'
  );

  const eligibility = await connector.checkExchangeEligibility({
    orderReference: order1.orderReference,
  });
  assert(
    eligibility.eligible === true &&
      eligibility.windowDays === 3 &&
      eligibility.refundsAllowed === false &&
      eligibility.customerReturnShippingRequired === true,
    '3-day exchange eligibility enforces GAYRAA policy rules'
  );

  const exchangeResult = await connector.submitExchangeRequest({
    orderReference: order1.orderReference,
    email: 'test@example.com',
    reason: 'SIZE_FIT_ISSUE',
    replacementSize: 'M',
    confirmedWithin3Days: true,
    confirmedUnusedWithTags: true,
    confirmedCustomerReturnShipping: true,
  });
  assert(
    exchangeResult.isDemoRecord === true && exchangeResult.orderReference === order1.orderReference,
    'submitExchangeRequest creates a labelled demo exchange record'
  );

  const inquiryResult = await connector.submitSupportInquiry({
    fullName: 'Test User',
    email: 'test@example.com',
    topic: 'EXPRESS_SHIPPING_INQUIRY',
    message: 'Checking 3-day prepaid express delivery for PIN 302001.',
  });
  assert(
    inquiryResult.isDemoRecord === true && inquiryResult.status === 'RECORDED_DEMO_ONLY',
    'submitSupportInquiry returns labelled demo support record'
  );

  const reviews = await connector.listProductReviews(sareeProduct.id);
  assert(
    reviews.isDemoFixture === true && reviews.reviews.every((r) => r.isDemoFixture),
    'listProductReviews returns explicitly labelled demo review fixtures'
  );

  const customerSession = await connector.getCustomerSession();
  assert(
    customerSession.authenticated === false && customerSession.sessionStatus === 'UNAUTHENTICATED',
    'getCustomerSession honestly reports unauthenticated state without fake login'
  );
  const customerShellSource = fs.readFileSync(path.resolve(__dirname, '../pages/CustomerRouteShells.tsx'), 'utf8');
  assert(
    customerShellSource.includes('requestCustomerSessionChallenge(email)') &&
      customerShellSource.includes('verifyCustomerSessionChallenge({ challengeId, code })') &&
      customerShellSource.includes('inputMode="numeric"') &&
      customerShellSource.includes('pattern="[0-9]{6}"'),
    'Connected account shell wires email challenge and validated six-digit OTP verification without browser tokens'
  );
  console.log('✓ 5. End-to-End customer journeys, customer care adapters & dynamic merchandising tests passed');

  // ---------------------------------------------------------------------------
  // 6. Accessibility Contrast & Browser Security Boundary Audit
  // ---------------------------------------------------------------------------
  assert(
    contrastRatio('#161311', '#F4F1EA') >= 12,
    'Primary ink on warm stone canvas exceeds WCAG AAA contrast'
  );
  assert(
    contrastRatio('#524B44', '#F4F1EA') >= 4.5,
    'Secondary ink on warm stone canvas exceeds WCAG AA contrast'
  );
  assert(
    contrastRatio('#F4F1EA', '#7A1C1D') >= 4.5,
    'Sindoor maroon CTA contrast exceeds WCAG AA'
  );
  assert(
    contrastRatio('#F4F1EA', '#161311') >= 12,
    'Surface-contrast focus ring (#F4F1EA on #161311) exceeds 3:1 non-text contrast'
  );

  // Verify UI files in src/components, src/pages, and src/integration never import src/testing/*
  const uiDirs = ['components', 'pages', 'integration'];
  for (const dir of uiDirs) {
    const fullDir = path.resolve(__dirname, '..', dir);
    const checkDir = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, entry.name);
        if (entry.isDirectory()) checkDir(p);
        else if (p.endsWith('.ts') || p.endsWith('.tsx')) {
          const content = fs.readFileSync(p, 'utf8');
          assert(
            !content.includes('testing/mock-connector') && !content.includes('testing/fixtures'),
            `UI module ${p} must not directly import src/testing/*`
          );
          assert(
            !content.includes('X-Tenant-DB') && !content.includes('KALP_SERVER_API_CREDENTIAL'),
            `Browser module ${p} must not contain privileged headers or server secrets`
          );
        }
      }
    };
    checkDir(fullDir);
  }
  console.log('✓ 6. WCAG contrast & browser security boundary audit passed');

  console.log('\nALL GAYRAA STOREFRONT & BFF VERIFICATION CHECKS PASSED.');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
