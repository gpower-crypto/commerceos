# CommerceOS

Merchant operations console: reserve stock, process sandbox Checkout, request and independently approve partial refunds, and reconcile uncertain outcomes. Synthetic data and sandbox only. No live funds or authorized cloud expenditure.

**Development candidate — draft workstreams; not a release.** The integrated CI workflow assembles pinned, unmerged W1–W3 and W6 commits on the W4 checkout. Do not merge or push from a local review checkout. Independent review and owner merge/release approval remain required.

## Start the local product review (no credentials)

Requirements: Git, Node 24.24.0, pnpm 10.24.0, Docker with Compose. Install pnpm using npm install --global pnpm@10.24.0.

In a fresh clone:

```sh
git clone https://github.com/gpower-crypto/commerceos.git
cd commerceos
git fetch origin
git switch --detach origin/work/W4-delivery
node scripts/assemble-review.mjs
docker compose up -d --wait db
pnpm install --frozen-lockfile
node scripts/local-build.mjs
node scripts/start-review.mjs
```

Open http://127.0.0.1:4173 in a browser. The sign-in page explicitly offers simulated test identities. Choose Alex (operator), Sam (finance), Taylor (viewer) or Jordan (foreign tenant). Use separate browser profiles/incognito windows for operator and finance. Alex can also switch to Cedar as a viewer. Five seeded orders include draft, reserved, checkout, paid and refund states. On an eligible paid order, the AI-assisted refund analysis panel uses a labelled deterministic model simulator. Supply a synthetic case, attest documented amount/reason, review the exact proposal and request a refund for independent finance approval. No external model call is made. See [controlled AI extension](docs/ai/controlled-refunds.md). Use the real application to create an order, reserve stock, open simulated Checkout, confirm payment, request a refund and approve it in the separate finance profile. The review harness uses actual PostgreSQL, HTTP, cookies, session middleware, durable jobs and frontend; external Google and Stripe are **simulated**. No real credentials or card data. The harness binds only to loopback and the disposable DB. Stop it with Ctrl+C and run docker compose down. Never run this harness against the persistent sandbox database.

## Run local tests

With the assembled candidate and disposable DB running:

```sh
pnpm exec playwright install chromium firefox
node scripts/run-local-tests.mjs
```

This runs the same build and deterministic test suite as CI. For the migration/restore rehearsal, install matching PostgreSQL 16 client tools (psql, pg_dump, pg_restore) and run node scripts/run-local-tests.mjs --restore. Do not run the review server and the automated suite concurrently (both use loopback port 4173).

## Actual external sandbox

Follow [integrated local runtime](docs/runbook/integrated-local.md) and [Stripe/Google verification](docs/runbook/sandbox-verification.md). Use the separate persistent Compose sandbox database; configure credentials locally only. Real runtime fails closed without valid sandbox credentials, configuration and migrations. Never paste credentials into chat or GitHub. No paid services are authorized.

## Design and evidence

[Approved review](docs/review.md) · [Contracts](docs/contracts/v1.md) · [Work orders](docs/work-orders.md) · [Acceptance gates](docs/acceptance.md) · [AGENTS.md](AGENTS.md). Current [verified local evidence and remaining gates](docs/evidence/local-implementation.md) and draft PRs #8–#11 and #13 record exact commits, results and limitations. No release acceptance is inferred from simulator results.
