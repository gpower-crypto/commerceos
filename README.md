# CommerceOS

[Browse the application source](https://github.com/gpower-crypto/commerceos/tree/review/local-acceptance) · [Run locally](#run-locally)

**Merchant operations, with reliable stock and money movement.**

CommerceOS is a full-stack merchant console for managing orders, reserving inventory, initiating hosted Checkout, requesting partial refunds and independently approving financial adjustments. It is built around a practical question: **what happens when a payment or refund may have succeeded, but the application cannot yet prove it?**

The application keeps inventory and refund capacity held until authoritative evidence permits a transition, separates requesters from approvers, and provides a durable audit trail. An optional controlled AI workflow helps operators prepare evidence-backed refund proposals without giving the model authority to move money.

The local application runs with synthetic merchant data and simulated Google, Stripe and AI services. The UI, database transactions and recovery worker are functional; external accounts and live payments are not required.

![CommerceOS orders console — actual local application](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/orders.png?raw=true)

[Product walkthrough](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/walkthrough.md) · [Engineering architecture](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/engineering.md) · [Test evidence](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/evidence/local-acceptance-handoff.md)

## Product workflows

| Operations | Finance |
| --- | --- |
| Create orders from a seeded catalog, reserve available stock, and open Checkout. | Inspect exact refund terms, independently approve or reject, and reconcile uncertain outcomes. |
| Follow payment status, request or withdraw a refund, inspect available stock and activity. | Inspect payment/refund balances and immutable AI proposal evidence before authorizing a request. |

| Inventory | Refund approvals |
| --- | --- |
| [![Inventory availability](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/inventory.png?raw=true)](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/inventory.png?raw=true) | [![Finance approval queue](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/refund-approvals.png?raw=true)](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/refund-approvals.png?raw=true) |

Explore the full [order detail](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/order-detail.png?raw=true), [AI proposal](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/ai-proposal.png?raw=true), [finance approval with evidence](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/finance-approval.png?raw=true) and [mobile AI workflow](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/mobile-proposal.png?raw=true). These are actual Playwright captures from the verified local application, not design mockups. [Screenshot provenance](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/screenshots/README.md).

## Run locally

Requires Git, Node **24.24.0**, pnpm **10.24.0**, and Docker with Compose. Install pnpm with `npm install --global pnpm@10.24.0` if needed.

```sh
git clone --branch review/local-acceptance https://github.com/gpower-crypto/commerceos.git
cd commerceos
docker compose up -d --wait db
pnpm install --frozen-lockfile
node scripts/local-build.mjs
node scripts/start-review.mjs
```

Open **http://127.0.0.1:4173**. No API keys, email addresses or real account credentials are needed. The local sign-in page explicitly selects synthetic identities:

| Test identity | Role |
| --- | --- |
| Alex Morgan | Operator, Northstar Supply; viewer in Cedar Workshop |
| Sam Rivera | Finance, Northstar Supply |
| Taylor Chen | Viewer, Northstar Supply |
| Jordan Lee | Operator, Cedar Workshop |

Use separate browser profiles for Alex and Sam. Five seeded Northstar orders cover draft, reserved, awaiting payment, paid and refund states; the catalog and tenant isolation are preconfigured. The review runtime creates a disposable PostgreSQL schema and binds to loopback only. Google, Stripe and the model are simulated; the actual UI, HTTP/session layer, database transactions and worker execute normally.

**Try the product:** create an order → reserve stock → complete simulated Checkout → request a partial refund → approve as finance → inspect settlement and activity. On an eligible paid order, analyze a documented synthetic case, review the proposed refund, confirm once, and inspect its evidence in finance approval. See the [five-minute walkthrough](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/walkthrough.md) for exact steps.

Stop with Ctrl+C, then `docker compose down`. Do not point the review harness or tests at the persistent sandbox database. 

## Architecture

```mermaid
flowchart LR
    UI["React / Vite console"] -->|"HTTPS / JSON"| API["Express API"]
    API -->|"Transactions, receipts"| PG[("PostgreSQL")]
    API -->|"Bounded immediate claim"| W["Durable worker"]
    PG <-->|"Jobs, leases, observations"| W
    W -->|"Stable operation key"| P["Stripe adapter"]
    P -->|"Canonical read-back"| W
    P -->|"Signed events"| API
    API -->|"Read-only evidence"| AI["Controlled proposal engine"]
    AI -->|"Validated proposal only"| API
```

React, TypeScript, Vite, TanStack Query and Radix UI; Express/Node, PostgreSQL, Zod contracts, Google OIDC/opaque sessions, Stripe SDK; Vitest, Playwright, axe and GitHub Actions. One API and one DB-backed worker, not a collection of microservices. The local harness substitutes the external adapters, not the authoritative domain.

- **Transactional correctness:** order/inventory locks and database constraints protect stock and refund capacity under concurrency.
- **Failure recovery:** persist operations before external I/O; signed events trigger canonical reads, not blind state updates. Leases and stable provider keys fence retries. Unknown outcomes retain holds; contradictory evidence freezes the aggregate.
- **Authorization:** tenant-scoped records, current membership checks, CSRF-protected opaque sessions, requester/approver separation and append-only activity.
- **Controlled AI:** two scoped read tools, strict proposal/abstention, exact evidence/terms validation, immutable expiry/revision-bound single-use confirmation. The ordinary finance and worker pipeline still controls refunds.

[Engineering decisions, sequences, invariants and trade-offs](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/engineering.md).

## Verification

Stop the local review server before running the tests; leave the disposable database running.

```sh
pnpm exec playwright install chromium firefox
node scripts/run-local-tests.mjs
```

Linux hosts may need `pnpm exec playwright install --with-deps chromium firefox`. Optional `node scripts/run-local-tests.mjs --restore` uses matching PostgreSQL 16 client utilities (or `PG16_CONTAINER_ID` for the disposable DB container). CI additionally builds the previous compiled runtime for rollback and builds/inspects the local container. `node scripts/eval-controlled-model.mjs` lists 24 synthetic external-model cases without any network call.

[![Integrated local acceptance](https://github.com/gpower-crypto/commerceos/actions/workflows/workstream-checkpoints.yml/badge.svg?branch=review%2Flocal-acceptance)](https://github.com/gpower-crypto/commerceos/actions/runs/50506614462)

The verified consolidated application run [50506614462](https://github.com/gpower-crypto/commerceos/actions/runs/50506614462) passed **95/95** tests: 57 core, 37 controlled AI evaluation/database checks, 1 AI end-to-end browser workflow. It also passed PostgreSQL migration/backup/restore, previous-runtime recovery, a non-root local image build, credential pattern scan and dependency audit.

| Local synthetic measurement | Observed | Target |
| --- | ---: | ---: |
| Order list p95 | 37.24 ms | 300 ms |
| Order detail p95 | 13.72 ms | 300 ms |
| Inventory p95 | 6.96 ms | 300 ms |
| Mutation receipt p95 | 12.01 ms | 500 ms |
| Signed webhook durable acknowledgment p95 | 8.31 ms | 500 ms |
| Emulated mobile LCP median | 1.21 s | 2.5 s |
| Compressed initial JavaScript | 131.5 KiB | 300 KiB |

Two tenants, 50 SKUs and 1,000 mixed-state orders per tenant; 100 requests per API metric at concurrency five on the local CI runner. Mobile: five Chromium runs, 4× CPU throttling and emulated Fast 4G. These are **local measurements**, not production throughput, actual external provider latency or deployment SLA. The 32 adversarial AI fixture cases measure deterministic guard behavior, not live model quality.

## Repository map

| Path | Responsibility |
| --- | --- |
| `apps/web/src/live.tsx`, `ai-panel.tsx` | API-backed console, workflow controls and AI proposal/evidence |
| `apps/api/src/app.ts`, `identity.ts` | HTTP routes, current membership, session/CSRF boundary |
| `packages/db/src/commerce.ts`, `reserve.ts`, `transaction.ts` | Financial/stock commands, locks, idempotent receipts |
| `packages/db/src/durable.ts`, `apps/worker/src/runner.ts` | Inbox, job claims, canonical reconciliation and recovery |
| `apps/api/src/ai/` | Tool plan, proposal validation and atomic human confirmation |
| `packages/contracts/`, `packages/db/migrations/` | Shared schemas and database invariants |
| `tests/deploy/`, `tests/evals/` | Browser, recovery, performance and controlled AI evidence |

## Application scope

One SKU line per order, one location, USD, one Checkout attempt per order, seeded membership, sandbox-only provider, no storefront, shipping, returns or live settlement. Refunds do not restock inventory. The local environment uses simulated external services; live provider configuration and hosting are documented separately.

[External sandbox instructions](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/runbook/sandbox-verification.md) · [Real-model evaluation instructions](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/ai/controlled-refunds.md) · [Future GCP / Vercel / Supabase mapping](https://github.com/gpower-crypto/commerceos/blob/review/local-acceptance/docs/runbook/future-hosting.md).

