# Integrated local candidate
No paid infrastructure is authorized. The integrated candidate CI locally merges pinned draft branch commits in an ephemeral checkout, without merging or pushing the actual branches. It executes real PostgreSQL/HTTP/worker integration using a deterministic provider simulator and explicitly test-only identity. This does not prove actual Stripe sandbox or Google OIDC behavior.

## Local environment after reviewed integration
Use Node 24.24.0 and pnpm 10.24.0. Clone and check out the reviewed integration candidate (the draft branches are not yet merged). Start local Compose and install frozen dependencies.

```sh
docker compose -f compose.sandbox.yaml up -d --wait db
pnpm install --frozen-lockfile
export DATABASE_URL=postgresql://commerceos_local:commerceos_local_only@127.0.0.1:55433/commerceos_sandbox
pnpm --filter @commerceos/db exec node scripts/migrate.mjs
node scripts/local-build.mjs
```

Use a dedicated free Stripe sandbox, not live keys. Set APP_ORIGIN=http://127.0.0.1:4173, STRIPE_ACCOUNT_ID, STRIPE_PAYMENT_METHOD_CONFIGURATION (card-only configuration ID), STRIPE_SANDBOX_SECRET_KEY, STRIPE_WEBHOOK_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SESSION_SECRET (at least 32 characters) in your local shell. Do not commit secrets. Configure Google callback APP_ORIGIN/auth/callback and the sandbox webhook endpoint, pinned API 2026-12-16.endive. Set GOOGLE_OPERATOR_SUB and GOOGLE_FINANCE_SUB to distinct actual Google subject IDs (optionally GOOGLE_VIEWER_SUB and GOOGLE_FOREIGN_SUB). Run COMMERCEOS_SEED_SYNTHETIC=1 pnpm --filter @commerceos/db exec node scripts/seed-local.mjs. Never use email as identity. Real runtime requires all configuration; startup verifies sandbox account/method configuration and does not start on mismatch. No hosted resources provisioned. If using Stripe CLI for local webhooks, use its sandbox-only credentials and endpoint secret; verify event API version. Actual endpoint registration and lifecycle not yet demonstrated.

Run two separate shells with the same environment:

```sh
node .runtime/apps/api/src/server.js
node .runtime/apps/api/src/server.js --worker
```

Visit APP_ORIGIN. Stop both processes only when no unresolved external operations exist. Use docker compose -f compose.sandbox.yaml down (without -v); retain the persistent sandbox volume. The separate compose.yaml is disposable and test-only. Never reset a database with unresolved external operations. Until actual sandbox credentials and account configuration are available, the CI simulator is the runnable automated integration evidence. 
