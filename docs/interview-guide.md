# CommerceOS — technical interview guide

Use this guide to explain the system in your own words. The strongest discussion is not a list of technologies: it is how correctness is preserved at a failure boundary. Run the application and follow the [walkthrough](walkthrough.md) before an interview.

## 60-second project explanation

CommerceOS is a merchant operations console for orders, inventory and payment/refund workflows. I designed it around the problem of ambiguous external payment outcomes: a successful provider request may lose its response, duplicate events may arrive, and concurrent operators may compete for limited stock or refund capacity. PostgreSQL enforces the authoritative financial/stock state; a durable worker uses leased jobs, immutable operation keys and canonical provider reconciliation. The React interface reflects those states instead of optimistically moving money. An optional controlled AI feature creates a validated, expiring refund proposal from scoped evidence; an operator confirms it once and a separate finance actor approves through the same deterministic refund pipeline.

Be precise about the scope: this is a synthetic local application, not a live commerce deployment. Actual external account configuration and live-model evaluation remain deferred.

## Code-reading route

| Read in this order | What to be ready to explain |
| --- | --- |
| [packages/db/migrations/001_orders_stock.sql](../packages/db/migrations/001_orders_stock.sql), [002_payments_jobs.sql](../packages/db/migrations/002_payments_jobs.sql) | Relational keys, quantity and money checks, order/reservation/payment/refund relations, durable operations |
| [packages/db/src/reserve.ts](../packages/db/src/reserve.ts) | Order/inventory locking, concurrent reservation, conflict and receipt |
| [packages/db/src/transaction.ts](../packages/db/src/transaction.ts), [commerce.ts](../packages/db/src/commerce.ts) | Transaction boundary, membership, receipt, immutable mutation, refund request/decision/cancel |
| [apps/worker/src/runner.ts](../apps/worker/src/runner.ts), [packages/db/src/durable.ts](../packages/db/src/durable.ts) | Claim, fence, authorize, apply, retry, reconcile, sweeps, audit |
| [apps/worker/src/stripe-provider.ts](../apps/worker/src/stripe-provider.ts), [webhook.ts](../apps/worker/src/webhook.ts) | Provider normalization, signed event ingress, canonical lookup, stable idempotency |
| [apps/api/src/identity.ts](../apps/api/src/identity.ts), [app.ts](../apps/api/src/app.ts) | OIDC flow, opaque session, CSRF, current roles, HTTP/error contract |
| [packages/db/src/reads.ts](../packages/db/src/reads.ts), [apps/web/src/live.tsx](../apps/web/src/live.tsx) | List summary, seek pagination, scoped query cache, polling, reload-safe command journal |
| [apps/api/src/ai/engine.ts](../apps/api/src/ai/engine.ts), [service.ts](../apps/api/src/ai/service.ts), [006_ai_proposals.sql](../packages/db/migrations/006_ai_proposals.sql) | Tool selection/output validation, snapshot, fingerprint, confirmation transaction |
| [tests/deploy/recovery.test.ts](../tests/deploy/recovery.test.ts), [integrated.test.ts](../tests/deploy/integrated.test.ts), [ai-browser.test.ts](../tests/deploy/ai-browser.test.ts) | Evidence that failure cases and actual UI flows behave correctly |
| [scripts/verify-migration-restore.mjs](../scripts/verify-migration-restore.mjs), [verify-previous-runtime.mjs](../scripts/verify-previous-runtime.mjs) | Actual restore and old compiled runtime compatibility |

## Engineering questions and answers to rehearse

**Two operators reserve the last item at the same time. Why does only one succeed?** Both commands lock the order, then inventory; the second checks the authoritative available quantity after the first transaction commits. Constraints are a last line of defense. Explain the 25-round barrier test in reserve.integration.test.ts. A read-before-write outside the transaction would not suffice.

**What happens when Stripe succeeds but the response is lost?** The immutable intent, stable provider key and first possible submit timestamp are persisted before provider I/O. A new worker reads canonical objects; if safe and eligible, it retries only the same key within the conservative horizon. It cannot blindly generate another refund or release held funds. The simulator demonstrates the lost-response path; real sandbox fault verification is deferred.

**Is this exactly-once execution?** No. The system combines durable at-least-once work, provider idempotency, database receipts, lease fencing, canonical observations and idempotent state application to preserve business invariants. External calls and DB commits are not atomic. Distinguish observed evidence from an absolute exactly-once claim.

**Why don't webhooks directly mark payments as paid?** Signatures prove origin/integrity, not event freshness or complete context. Events can be duplicated/out of order; persist the inbox and use canonical provider reads with exact mapping and revision checks. Ack follows durable storage, not eventual business completion.

**What does a lease protect?** A token and expiration establish current ownership; the DB revalidates before dispatch and before applying results. The runner also has bounded timeout and safe dispatch horizon. An expired worker cannot use its old grant to mutate; a successor reconciles. Lease protection is not a provider-wide distributed transaction.

**How are refunds prevented from exceeding captured amount?** The payment aggregate is locked; requests reserve refundable capacity, with database check constraints and exact minor-unit arithmetic. Approval authorizes the existing held amount, not another arbitrary request. Unknown outcomes retain holds. Two approved operations dispatch serially.

**What if external payment state contradicts local stock release?** Freeze the known aggregate, preserve money/stock rather than inventing a compensating transition, and require read-only reconciliation/escalation. Show why availability is intentionally sacrificed in uncertainty.

**How do you enforce authorization across tenants?** Current membership is resolved on the server, tenant ID is present in resource queries and composite FK paths, command role checks run within the transaction, and the requester cannot approve their own refund. CSRF/origin checks and opaque sessions protect the HTTP boundary. UI capability flags are not a security guarantee.

**How does the AI feature avoid dangerous tool execution?** The model selects only two reads, receives scoped evidence, and proposes/abstains. The deterministic gate compares exact attested terms and all evidence IDs; the DB binds proposal to actor/tenant/revisions/expiry. Human confirmation consumes it atomically through the existing request command; independent finance approval is unchanged. Attestation is not external documentation verification. Explain the 32 adversarial fixture evals versus the unexecuted 24-case actual-model dataset.

**Why PostgreSQL instead of Redis/Kafka/Temporal?** The bounded portfolio product benefits from transactional coupling of job/inbox/command state and simple operations. SKIP LOCKED and durable scheduling suffice for the demonstrated scale. At larger load, evaluate queue throughput, connection budgets, indexes and partitioning before changing architecture; there is no proven production bottleneck.

**How do you handle schema changes and rollback?** Additive migrations with registry/hash and lock; actual PG16 dump/restore into a separate DB. A previous compiled runtime read/wrote upgraded state and reconciled a restored uncertain refund without additional provider mutations. Never restore over unresolved real financial state or drop columns casually.

**How did you measure performance and accessibility?** Explain the two-tenant 2,000-order mixed fixture, 100 requests per metric at concurrency five and actual HTTP p95, plus local browser LCP under emulated mobile throttling. CI verified 320px reflow and axe/keyboard/browser flows; no production load or WCAG certification. The order summary avoids repeated per-row aggregation and uses stable seek pagination, not unbounded client downloads.

## Demonstrable evidence and accurate resume wording

Use these only after you have personally understood the relevant code and can explain it under questioning.

- **Full-stack:** Built a React/TypeScript merchant operations console and Node/PostgreSQL backend for inventory reservations and payment/refund workflows; enforced transactional stock/capacity constraints, tenant-scoped authorization and independent finance approval, with 95 passing automated tests across local browser/database/recovery suites.
- **Backend/reliability:** Implemented a Stripe sandbox adapter and durable job/inbox reconciliation with signed webhook verification, stable idempotency keys, lease fencing and canonical read-back; demonstrated concurrent last-unit/refund races and interrupted-operation recovery using real PostgreSQL and a simulated provider.
- **Applied AI:** Implemented a controlled refund proposal workflow with typed read tools, schema/evidence validation, expiring single-use operator confirmation and independent finance approval; tested 32 adversarial simulated-model cases with zero unauthorized financial effects in the evaluated DB fixtures.
- **Delivery:** Rehearsed PostgreSQL backup/restore and recovery using a previous compiled runtime; built a non-root local container and measured local order-list p95 of 37.24 ms on a 2,000-order mixed synthetic fixture (100 requests, concurrency five).

Do not claim production usage, live Stripe settlement, actual Google login verification, real LLM evaluation scores, cloud deployment, production SLA, user counts or fully certified accessibility. The project is portfolio engineering evidence, not professional employment tenure. [CI evidence](https://github.com/gpower-crypto/commerceos/actions/runs/50506614462) and [screenshot walkthrough](walkthrough.md) support these claims; the final independent review and owner merge authorization are still separate.
