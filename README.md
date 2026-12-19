# CommerceOS

Merchant operations workbench: reserve stock, process sandbox Checkout and independently approve/reconcile a partial refund. Synthetic data and sandbox only. No live funds.

**Status: approved design; W0 bootstrap under review.** No functional application yet. See [approved review](docs/review.md), [W0 implementation baseline](docs/w0-baseline.md), [contract spec](docs/contracts/v1.md), [work orders](docs/work-orders.md), [release gates](docs/acceptance.md), [AGENTS.md](AGENTS.md).

## W0 developer setup

Install Node 24.24.0 and pnpm 10.24.0 (e.g. npm install --global pnpm@10.24.0). Clone repository and switch to approved W0/integration commit. 
- Normal: pnpm install --frozen-lockfile
- During initial bootstrap only, if lockfile absent: pnpm install --lockfile-only, inspect and commit lockfile via reviewed PR; then pnpm install --frozen-lockfile. Do not hand-author a lockfile.
- pnpm lint; pnpm typecheck; pnpm test; pnpm build; pnpm audit --audit-level high.
- Shared schemas in packages/contracts/src, deterministic synthetic fixtures in tests/fixtures, schema and timing tests in tests/contracts.test.ts.

Application start, PostgreSQL migration/seed, actual Stripe sandbox, browser suite and deploy commands will be implemented by W1–W4. Do not interpret these bootstrap tests as application release tests. Workstream dispatch blocked until W0 lockfile, checks, contract review and independent review pass. No live credentials, no provisioned cloud resources.
