# CommerceOS

A merchant operations console for stock reservations, sandbox Checkout, partial refunds with independent finance approval, durable reconciliation, and controlled AI-assisted refund proposals. Synthetic data only; no live funds or authorized cloud expenditure.

**Consolidated local acceptance candidate — not a release.** The complete source is in `review/local-acceptance`; no workstream merges are needed locally. Review the exact PR head before use. The owner has accepted the feature-development evidence; independent review and authorized merge into `integration/v1` remain required. `main` remains the approved release target, not a local acceptance branch.

## Start the local product review (no credentials)

Requirements: Git with access to this private repository, Node **24.24.0**, pnpm **10.24.0**, Docker with Compose. Install pnpm with `npm install --global pnpm@10.24.0` if needed.

```sh
git clone https://github.com/gpower-crypto/commerceos.git
cd commerceos
git fetch origin
git switch --detach origin/review/local-acceptance
git rev-parse HEAD
docker compose up -d --wait db
pnpm install --frozen-lockfile
node scripts/local-build.mjs
node scripts/start-review.mjs
```

For a reproducible review of a specific verified revision, replace the branch in the checkout command with the full commit SHA in the acceptance PR's evidence comment. No separate assembly command is required. The older `node scripts/assemble-review.mjs` is now a compatibility check only; it never merges.

Open **http://127.0.0.1:4173**. Choose Alex (operator), Sam (finance), Taylor (viewer), or Jordan (other tenant). Use separate browser profiles for operator and finance. Alex can switch to Cedar as a viewer. Seeded orders include draft, reserved, checkout, paid and refund states.

Try: create an order → reserve stock → simulated Checkout → confirm payment → request partial refund → finance review/approve → confirm settlement and inspect activity. On a paid eligible order, analyze a synthetic case with documented amount and reason, review the AI proposal, request it once, and inspect its evidence in the separate finance profile. The local harness uses actual PostgreSQL, HTTP, session middleware, durable jobs and the built frontend. Google, Stripe and the AI model are explicitly simulated. No external credentials or card data. Stop with Ctrl+C, then `docker compose down`. Do not run against the persistent sandbox DB.

## Test locally

With disposable Compose DB running, stop the review server first (both use port 4173).

```sh
pnpm exec playwright install chromium firefox
node scripts/run-local-tests.mjs
```

Linux hosts may need `pnpm exec playwright install --with-deps chromium firefox`. For the migration/restore rehearsal, install PostgreSQL 16 client utilities or set `PG16_CONTAINER_ID` to the disposable Compose DB container ID; run `node scripts/run-local-tests.mjs --restore`. CI additionally builds the previous compiled runtime for rollback, builds and inspects the local image, and captures screenshots. `node scripts/eval-controlled-model.mjs` is a 24-case dry run with no external calls.

## External verification and future hosting (deferred)

- [Integrated local sandbox runtime](docs/runbook/integrated-local.md)
- [Stripe sandbox and Google OAuth verification](docs/runbook/sandbox-verification.md)
- [Controlled AI and opt-in external evaluation](docs/ai/controlled-refunds.md)
- [GCP / Vercel / Supabase hosting responsibilities](docs/runbook/future-hosting.md)

No deployment, resource provisioning, billing changes, live Stripe or external model execution is authorized. Never paste credentials into chat or GitHub.

## Evidence and review

[Local handoff](docs/evidence/local-acceptance-handoff.md) · [Verified feature-development evidence](docs/evidence/local-implementation.md) · [Acceptance gates](docs/acceptance.md) · [Approved architecture](docs/architecture.md) · [API contracts](docs/contracts/v1.md) · [Independent review issue #14](https://github.com/gpower-crypto/commerceos/issues/14).

Original workstream PRs retain their history and are superseded for integration by the consolidated review candidate. Only a fresh independent review and explicit owner approval can authorize target-branch merge or release. Do not interpret simulator results as actual provider or deployed evidence.
