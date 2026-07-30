# Booker Admin — v3 (Vite/React + Netlify Functions)

Full rewrite of the Booker Admin Panel off Next.js: **Vite/React SPA** frontend
+ **Netlify Functions (Express)** REST API backend, same Postgres database
(via Prisma) as before, extended with the P0/P1 modules identified in the
audit (Modifiers, Recipes/BOM, Taxes, Suppliers, Warehouses, Audit Logs,
Notifications, RBAC, real thermal/KOT printing).

## Setup

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL, JWT secrets, etc.
npm run db:generate
npm run db:migrate     # creates tables incl. all v3 additions
npm run db:seed        # optional demo data — owner@demo.com / demo1234
```

Run locally two ways:
- `npm run dev` — full Netlify emulation (functions + SPA + redirects), closest to production
- `npm run dev:vite` + `npm run dev:server` in two terminals — faster iteration, skips the Netlify CLI

Deploy: connect the repo in Netlify, build command `npm run build`, publish
dir `dist`, functions dir `netlify/functions` — all already set in `netlify.toml`.

## What changed from the Next.js version

- Server Actions → REST API (`server/src/routes/*.ts`), one Express app,
  mounted as a single Netlify Function (`netlify/functions/api.ts`) so
  there's one cold start, not 25.
- Cookie-based owner/employee/super-admin sessions → JWT (access + refresh),
  sent as `Authorization: Bearer` headers, not cookies.
- No `middleware.ts` route protection → central `requireAuth` +
  `requirePermission()` on every route.
- No validation → Zod schemas on every route (`server/src/schemas/index.ts`).
- No audit trail → `AuditLog` model + `recordAudit()` helper, called on
  price changes, voids, refunds, role changes, settings edits.
- Inventory never depleted → Recipe/BOM model + automatic stock deduction
  when an order is billed (`server/src/lib/stock.ts`).
- Printer config was metadata-only → real ESC/POS byte generation for KOT
  and Bill printing (`server/src/lib/escpos.ts`), routed by category.

## v3.1 additions (this pass)

- **Password reset** — `POST /api/auth/forgot-password` + `/reset-password`,
  hashed single-use token with 1hr expiry stored on `Company`
  (`resetTokenHash`/`resetTokenExpiresAt`, already in the schema but unused
  before now). Frontend: `ForgotPassword.tsx` / `ResetPassword.tsx`, linked
  from Login.
- **Finance/Expenses module** — was pure schema (`Expense` model existed,
  zero routes). Added `server/src/routes/finance.ts`
  (CRUD + `/finance/summary` — totals by category vs. revenue from billed
  orders in a date range, all audited) and a dedicated `Finance.tsx` page.
  New `finance:read`/`finance:write` permissions, granted to MANAGER by default.
- **Self-service leave requests** — `Attendance.tsx` only ever showed the
  *approval* side of `LeaveRequest`; staff had no way to submit one from the
  UI even though the backend endpoint existed. Added an "Apply for leave"
  form visible to every logged-in user.
- **Onboarding wizard** — `Company.onboardingStep` existed in the schema but
  nothing read or wrote it. Added `PATCH /api/restaurant/onboarding-step`
  and an `Onboarding.tsx` page; new owners with zero branches are redirected
  there automatically (`AppShell.tsx`) to create their first branch before
  reaching the dashboard.
- **Email delivery** — ported the Resend-based `lib/email.ts` from the old
  Next.js app (fails safe: logs instead of throwing if unconfigured).
- **SimpleCrudPage got Edit** — Suppliers/Taxes/Coupons/Printers already had
  working `PATCH` routes on the backend that the generic list UI never
  exposed; it only supported create + list. Now supports edit-in-place too.
- **Tests** — first test suite in the project: `server/tests/permissions.test.ts`
  (catches typo'd/orphaned permission strings, sanity-checks role hierarchy)
  and `server/tests/stock.test.ts` (deduction math for `deductStockForOrder`
  against a fake Prisma client, no DB needed). Run with `npm test` (vitest).

## v3.2 additions

- **Feedback & Reviews module** — the `Feedback` model existed but had zero
  routes anywhere except a read-only include on the customer detail view.
  Added a public guest submission endpoint
  (`POST /api/guest/:restaurantId/:tableId/feedback`, ties to a `Customer`
  by phone if one matches) and an admin-facing `server/src/routes/feedback.ts`
  (list + rating summary/distribution), new `feedback:read` permission, and
  a dedicated `Feedback.tsx` page with a star-distribution chart.
- **Super Admin console** — `server/src/routes/superAdmin.ts` (list all
  companies, suspend/reactivate) existed with no frontend at all. Added
  `SuperAdmin.tsx`: company list with owner/branch/status/paid-until
  columns, search, and suspend/reactivate actions. Only rendered in the nav
  and only reachable for `role === 'SUPER_ADMIN'` — regular owners/staff
  never see it.

## v3.3 — zero-terminal Netlify deploy

The build script now runs `prisma db push` automatically before `vite build`.
That means Netlify's own build servers create/update every table for you on
each deploy — **you never need to run a migration command yourself**, from
a terminal or otherwise. The full deploy is three things done in a browser:

1. Get this code into a GitHub repo (any way you like — web upload, a
   friend's laptop for five minutes, whatever's easiest for you).
2. Netlify → "Import from Git" → pick that repo.
3. Set `DATABASE_URL`, `DIRECT_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`
   in Site settings → Environment variables, then deploy.

**Caveat, stated plainly:** `db push --accept-data-loss` is convenient for a
brand-new or early-stage database — it syncs the schema without requiring a
migration-history file. But as the name says, if you later remove or
narrow a column that already has data in it, this will drop that data
without asking. Once this is running against a real restaurant's live
data, switch to `prisma migrate deploy` with committed migration files
instead — safer, and it gives you a diffable history of every schema
change.

## v3.5 — real aggregator webhook ingestion

`server/src/routes/onlineOrders.ts` was a `501` stub before. Now implemented:

- **`AggregatorConfig` + `MenuItemChannelMapping`** (new Prisma models) — per
  restaurant, per platform: merchant ID, webhook secret, enabled flag; and a
  mapping from your `MenuItem` to that platform's own item ID, since
  incoming orders reference items by the platform's ID, not yours.
- **Signature verification** (`server/src/lib/webhookSignatures.ts`) —
  real HMAC-SHA256 verification for Swiggy/Zomato over the raw request
  body (captured via a `verify` hook on `express.json()` in `app.ts`,
  since re-serializing the parsed JSON can differ byte-for-byte from what
  was actually signed). **ONDC is honestly NOT implemented** — it runs on
  the Beckn protocol (Ed25519 keys exchanged at network registration, not
  a shared-secret HMAC), which is a meaningfully different, more involved
  integration. `verifyOndcSignature()` always returns `false` on purpose,
  so a real ONDC request can never slip through something that only looks
  like it verifies — wire up the actual Beckn signing flow before enabling
  that channel.
- **The exact webhook JSON shape per platform is a placeholder**, clearly
  marked in `normalizePayload()`. I don't have current, verified payload
  schemas for Swiggy/Zomato/ONDC — rather than guess a specific shape and
  have it silently break, everything downstream (routing, signature
  check, item mapping, order creation, duplicate-webhook protection) is
  built and correct against one normalized internal shape; adapting each
  platform's real payload into that shape is a small, isolated function to
  fill in once you have partner API access.
- Rejects (422) rather than silently drops order items with no mapping yet,
  so a paid order never loses line items — the platform's webhook retry
  will succeed once the mapping is added.
- Admin UI: `OnlineOrders.tsx` now has a connections panel (merchant
  ID/secret per platform) and an item-mapping panel, not just a read-only
  order list.

## v3.6 — mandatory secrets in production

`JWT_ACCESS_SECRET`/`JWT_REFRESH_SECRET` used to silently fall back to a
hardcoded dev value if unset — meaning a forgotten env var in Netlify
wouldn't break the deploy, it would just quietly run on a signing secret
that's sitting in plain text in this same repo. Now `server/src/middleware/auth.ts`
throws at startup if either is missing while `NODE_ENV=production`. The
dev fallback still works locally so `npm run dev` doesn't require secrets
to be set just to poke at the app.

## v3.7 — real QR self-ordering, branch comparison, GST invoices

- **QR self-ordering was actually incomplete before this** — the backend
  (`qrGuest.ts`) had menu/order/status/service-request/feedback endpoints,
  but nothing generated a QR code and nothing rendered the guest-facing
  page it would point to. Added both:
  - `GuestOrder.tsx` at `/order/:restaurantId/:tableId` — public, no auth,
    browse menu → cart → place order → poll status → call waiter/request
    bill → leave a star rating once billed. Uses a separate unauthenticated
    axios instance, not the staff `api` client (which expects a Bearer
    token and redirects to `/login` on 401 — wrong behavior for a diner).
  - `Tables.tsx` now generates a real QR code per table (`qrcode.react`,
    new dependency) pointing at that guest page, with a PNG download.
- **Branch comparison dashboard** (`/branch-comparison`) — revenue, order
  count, avg order value, expenses, net, and average rating side by side
  across every branch under the company. Owner-only: gated on
  `actorType === 'OWNER'`, not on a permission string, since a
  branch-scoped MANAGER shouldn't see other branches' numbers regardless
  of their reports permission.
- **GST tax invoices** — `/invoice/:orderId`, a print-friendly view (CSS
  `@media print` hides the UI chrome) showing GSTIN/FSSAI, itemized lines,
  CGST/SGST split from the order's existing tax amount, discount, total,
  payment method. Linked from POS right after billing an order. Assumes
  intra-state supply (CGST+SGST) — flagged in a comment, since IGST would
  apply for genuinely inter-state delivery, which isn't a realistic
  scenario for dine-in/local delivery.

## v3.8 — QR Maker hub + UPI Scan-to-Pay

- **`QrCodes.tsx`** (`/qr-codes`) — a real QR maker, not just the per-table
  one from before: digital menu QR (view-only, no ordering — for flyers/
  Instagram/entrance signage), UPI Scan-to-Pay QR, and a generic
  custom-link QR for anything else (Google reviews, WhatsApp, etc). All
  downloadable as PNG.
- **Digital menu, table-less** — added `GET /api/guest/:restaurantId/menu`
  (no `tableId`) and `MenuView.tsx` at `/menu/:restaurantId` for QR codes
  that should just show the menu, not open an ordering session.
- **UPI Scan-to-Pay** — new `Restaurant.upiVpa` field (set in Settings,
  alongside GSTIN which is now actually editable post-signup — it wasn't
  before). Generates a standard `upi://pay?...` deep link as a QR, both in
  the QR Maker hub (optional fixed amount) and automatically on the
  printed invoice for the exact order total when the order isn't already
  marked paid.

## v3.9 — combo meals + marketing campaigns

- **Combo/bundle meals** — `MenuItem.isCombo` + a new `ComboComponent`
  model describing what a combo contains. Deliberately display-only:
  pricing and stock deduction still come from the combo's own `price` and
  `recipeItems`, exactly like any other menu item — set the combo's recipe
  to what it actually consumes. `ComboComponent` only drives the KOT/kitchen
  ticket breakdown (e.g. "1x Family Combo (1x Burger, 2x Fries, 1x Coke)")
  so kitchen staff can see what to actually plate. Managed from Menu.tsx —
  mark an item as a combo, then edit its contents in a modal.
- **Marketing campaigns** (`/campaigns`) — segment customers (all /
  inactive 30+ days / top 100 spenders), compose a subject + message,
  send via the existing Resend email integration, with a sent/audience
  history log. Email-only, stated plainly in the UI: customers are
  phone-first in this schema, so a blast only reaches whoever also has an
  email on file. SMS/WhatsApp would need a separate provider (Twilio,
  Gupshup, etc.) that isn't wired up.
- Added `Customer.email` (was phone-only before) so campaigns have
  somewhere to send to — exposed in the Customers.tsx create form too.
- **Self-correction worth flagging**: partway through this pass, an edit
  briefly deleted the `MenuItemChannelMapping` model from the schema
  entirely (a `str_replace` that added `ComboComponent` didn't preserve
  the original model it was inserting next to). Caught by checking the
  model count and brace balance before moving on, and restored — final
  schema has all 44 models and balances. Mentioning this because silently
  fixing my own mistakes without saying so would be the wrong instinct;
  better to show the check that caught it.

## Honest gaps — what's stubbed or not done

- **ONDC signature verification** is intentionally unimplemented (see
  above) — needs real Beckn protocol integration and network credentials.
- **Exact aggregator webhook payload shapes** are placeholders pending
  real partner API docs (see above) — the adapter seam is small and
  isolated, but untested against a live payload from any platform.
- **Owner password reset flow**: now implemented (see v3.1 additions above).
- **Rate limiting on the public QR-ordering route** is in-memory
  (`server/src/middleware/rateLimit.ts`) — fine as defense-in-depth, but
  Netlify Function containers aren't guaranteed to stay warm/shared, so
  don't rely on it alone. Comment in the file points to real options
  (Netlify rate limiting rules, Upstash Redis).
- **Test coverage is a start, not comprehensive.** `permissions.ts` and
  `stock.ts` have real unit tests now; the route handlers themselves
  (auth, orders, finance, etc.) still have none — those need either a test
  database or a mocked Prisma client per route file.
- **Not run through a real `npm install` / `tsc` / `prisma generate`** in
  this environment (no network access) — I hand-verified every Prisma field
  reference against the schema, but you should run `npm run typecheck` and
  `npx prisma validate` before deploying, and treat the first real build as
  the actual verification step.
- **Frontend is functional, not polished** — a generic CRUD table
  (`src/components/SimpleCrudPage.tsx`) covers Suppliers, Coupons, Taxes,
  Printers, and Warehouses; it now supports edit + delete, not just create +
  list, but it's still a plain table, not a bespoke UI. POS/Menu/Kitchen/
  Inventory/Employees have bespoke UIs since they needed it. No design pass,
  no mobile layout. Printers and Warehouses opt out of edit/delete
  (`allowEdit={false} allowDelete={false}`) since their backend routes only
  support create/list (+ toggle/set-default for printers) — add `PATCH`/
  `DELETE` routes there before turning those props back on.
- **booker-captain-web** (the separate staff app) still expects the old
  data shapes for anything it reads — the v3 schema additions are all
  additive/nullable so it shouldn't break, but its own auth still needs the
  old employee-cookie pattern unless you migrate it to the new JWT auth too.

## Where things live

- `prisma/schema.prisma` — v2 models unchanged, v3 additions clearly marked
- `server/src/app.ts` — the whole API surface in one file (route mounting)
- `server/src/lib/permissions.ts` — the RBAC permission matrix, single
  source of truth for "who can do what"
- `server/src/lib/stock.ts` — recipe-driven auto stock deduction
- `server/src/lib/escpos.ts` — thermal printer command generation
- `src/pages/` — one file per admin module
