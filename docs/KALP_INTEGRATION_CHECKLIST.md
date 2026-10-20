# GAYRAA — Kalp Stage B Integration & Acceptance Checklist

**Current Milestone Status:**
- **Stage A Frontend Prototype & Production-Ready Shell:** Implemented
- **Same-Origin Storefront BFF (`/api/storefront/v1/*`):** Implemented with strict tenant, credential, proof, session, CSRF, and idempotency boundaries.
- **Live Kalp Integration:** Partial Stage B — catalog, public reviews, guest proof, customer session/data mutations, support, and exchange contracts are mapped. Cart, checkout, and homepage CMS remain explicitly unavailable for the contract reasons below.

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
| CMS Home | `getHomePage()` | `GET /api/storefront/v1/home` | Dynamic `PageManifest` slots | `503 UPSTREAM_UNAVAILABLE` |
| Catalog | `getCollections()` / `getCollection()` / `searchProducts()` / `getProduct()` | `GET /api/storefront/v1/collections*`, `/search`, `/products/:slug` | Jaipur demo fixtures | Mapped to verified Commerce reads |
| Cart | `getCart()` / `addCartItem()` / `updateCartItem()` / `removeCartItem()` | `/api/storefront/v1/cart*` | Revision-checked in-memory bag | `503 UPSTREAM_UNAVAILABLE` |
| Checkout | `getCheckoutQuote()` / `createOrder()` | `POST /api/storefront/v1/checkout/quote`, `/orders` | Minor-unit quote, expiry, idempotency | `503 UPSTREAM_UNAVAILABLE` |
| Order Lookup | `lookupOrder()` | `POST /api/storefront/v1/orders/lookup` | Demo order reference lookup | `503 UPSTREAM_UNAVAILABLE` |
| Support | `submitSupportInquiry()` | `POST /api/storefront/v1/support/inquiries` | Labelled demo inquiry record | Mapped; order-linked requests consume server-held proof and require idempotency |
| 3-Day Exchange | precise optional proof methods | `/api/storefront/v1/orders/:id/exchange-*` | Enforces demo policy | Mapped; legacy UI routes stay unavailable because they omit order-line ID and quantity |
| Customer Auth | OTP/session, orders, addresses, saved-item methods | `/api/storefront/v1/customer/*` | Honest unauthenticated / capability-gated state | Mapped at adapter level; UI gate remains closed pending OTP screens |
| Reviews | `listProductReviews()` plus optional verified submit | `GET /api/storefront/v1/products/:id/reviews`, `POST /customer/reviews` | Labelled demo review fixtures | Public reads and verified submissions mapped |

## 3. Stage B Upstream Wiring Steps (When Official Kalp Contract Is Ready)

1. Configure server-only environment variables (`KALP_UPSTREAM_BASE_URL`, `KALP_TENANT_ID`, `KALP_SERVER_API_CREDENTIAL`, and a dedicated `KALP_BFF_COOKIE_SECRET`) on the BFF host.
2. Add an upstream cart revision or conditional-write contract. Current `/commerce/cart` responses contain item arrays only, so the storefront's `expectedRevision` conflict guarantee cannot be implemented safely across BFF instances.
3. Reconcile checkout quote timing. `/commerce/checkout/quotes` requires email, phone, recipient name, and full address, while the preserved UI requests a quote before those fields are complete. The upstream order request also requires `quoteChecksum`, which must remain server-authoritative.
4. Publish a storefront-compatible typed home manifest, or define an approved deterministic mapping. `/publishing/public/{tenant}/site` currently returns generic `kind` blocks whose required fields do not match `PageManifest` sections (notably media and CTA variants).
5. Add OTP challenge/verification screens before enabling connected customer-account capabilities. Add order line and quantity selection before enabling the legacy exchange UI.
6. Flip `liveKalpConnected: true` only after live upstream health checks pass for the capabilities being advertised.
