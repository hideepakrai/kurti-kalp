# GAYRAA — Kalp Stage B Integration & Acceptance Checklist

**Current Milestone Status:**
- **Stage A Frontend Prototype & Production-Ready Shell:** Implemented
- **Same-Origin Storefront BFF (`/api/storefront/v1/*`):** Implemented with strict tenant, credential, proof, session, CSRF, and idempotency boundaries.
- **Live Kalp Integration:** Stage B application wiring complete — catalog, typed public home content, revision-safe cart, checksum-bound checkout/order creation, public reviews, guest proof, customer session/data mutations, support, and customer-authorized exchanges are mapped. Live acceptance still depends on deployment configuration and upstream health.

---

## 1. Security & Boundary Rules Enforced in This Repository

- [x] Browser code calls **only** same-origin `/api/storefront/v1/*` in `connected` mode via `HttpStorefrontConnector`.
- [x] Zero privileged Kalp Admin (`/api/admin/*`), Commerce, Mongo, or `X-Tenant-DB` headers exist in browser code; BFF actively rejects forbidden client headers (`X-Tenant-DB`, `X-Kalp-Tenant`, `X-Kalp-Admin-Key`, `X-Mongo-Uri`) with HTTP 400 `VALIDATION_ERROR`.
- [x] Zero secrets, API keys, or bearer tokens are placed in `VITE_*`, `localStorage`, or client bundles.
- [x] Session continuity uses `HttpOnly; SameSite=Lax` cookies (`gayraa_sf_sid`) managed by `/server/storefront-bff.ts` and sent with `credentials: 'include'`.
- [x] Every request sends and echoes `X-Correlation-Id` across the connector and BFF error envelopes.
- [x] Concurrent identical GET requests are deduplicated in `HttpStorefrontConnector`, and safe retries are restricted strictly to idempotent GET reads on transient network/502/504/429 errors.
- [x] Mock fixtures (`src/testing/fixtures/*`) and `LocalMockStorefrontConnector` (`src/testing/mock-connector.ts`) are isolated to development/test modules and stripped from `vite build`.
- [x] Missing backend configuration renders `<UnavailableModePanel />` and never silently falls back to fake live data.

## 2. StorefrontConnector & BFF Endpoint Matrix

| Domain | Connector Method | Same-Origin BFF Route | Stage A Demo Mode | Connected Mode (Pending Upstream) |
| :--- | :--- | :--- | :--- | :--- |
| Capabilities | `getCapabilities()` | `GET /api/storefront/v1/capabilities` | Enabled (`mode: 'demo'`) | Returns `mode: 'connected'`, `liveKalpConnected: false` |
| Config | `getStorefrontConfig()` | `GET /api/storefront/v1/config` | Verified GAYRAA config | Verified GAYRAA config |
| Navigation | `getNavigation()` | `GET /api/storefront/v1/navigation` | Primary + capability-gated footer | Primary + capability-gated footer |
| CMS Home | `getHomePage()` | `GET /api/storefront/v1/home` | Dynamic `PageManifest` slots | Generic public blocks are projected into a typed section; unknown kinds are preserved as unsupported and not guessed |
| Catalog | `getCollections()` / `getCollection()` / `searchProducts()` / `getProduct()` | `GET /api/storefront/v1/collections*`, `/search`, `/products/:slug` | Jaipur demo fixtures | Mapped to verified Commerce reads |
| Cart | `getCart()` / `addCartItem()` / `updateCartItem()` / `removeCartItem()` | `/api/storefront/v1/cart*` | Revision-checked in-memory bag | Mapped to atomic upstream cart revisions; guest identity remains in an encrypted BFF cookie |
| Checkout | `getCheckoutQuote()` / `createOrder()` | `POST /api/storefront/v1/checkout/quote`, `/orders` | Minor-unit quote, expiry, idempotency | Full details collected before quoting; checksum remains encrypted in BFF cookie; order mutation is idempotent |
| Order Lookup | `lookupOrder()` | `POST /api/storefront/v1/orders/lookup` | Demo order reference lookup | `503 UPSTREAM_UNAVAILABLE` |
| Support | `submitSupportInquiry()` | `POST /api/storefront/v1/support/inquiries` | Labelled demo inquiry record | Mapped; order-linked requests consume server-held proof and require idempotency |
| 3-Day Exchange | guest-proof methods plus customer eligibility/request methods | `/api/storefront/v1/orders/:id/exchange-*`, `/customer/orders/:id/exchange-*` | Enforces demo policy | Signed-in customers select an owned order line and quantity; BFF restores server-held session/CSRF and preserves idempotency. Guest proof remains available and unchanged |
| Customer Auth | OTP/session, orders, addresses, saved-item methods | `/api/storefront/v1/customer/*` | Honest unauthenticated state | Email challenge, six-digit verification, session-backed order history, and address reads are connected |
| Reviews | `listProductReviews()` plus optional verified submit | `GET /api/storefront/v1/products/:id/reviews`, `POST /customer/reviews` | Labelled demo review fixtures | Public reads and verified submissions mapped |

## 3. Deployment Acceptance Steps

1. Configure server-only environment variables (`KALP_UPSTREAM_BASE_URL`, `KALP_TENANT_ID`, `KALP_SERVER_API_CREDENTIAL`, and a dedicated `KALP_BFF_COOKIE_SECRET`) on the BFF host.
2. Configure live tenant catalog/content, exchange policy, email delivery, shipping, and payment providers.
3. Exercise catalog, cart, checkout, OTP/customer data, guest proof, support, reviews, and both guest/customer exchange paths against the deployed tenant.
4. Flip `liveKalpConnected: true` only after live upstream health checks pass for every capability being advertised.
