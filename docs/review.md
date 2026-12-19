# CommerceOS — first-release design review
Status: APPROVED WITH IMPLEMENTATION CLARIFICATIONS · 2026-12-19 · Owner: project maintainer (system decisions)
Owner explicitly approved D01–D12 on 2026-12-19, subject to the binding clarifications below. W0 authorized; W1–W4 authorized only after shared prerequisites verified and independently reviewed. Release approval remains separate. Scope: synthetic merchants, sandbox payments only.

## Read in this order
1. [Sources and evidence](sources.md)
2. [Product and operator designs](product.md)
3. [Architecture and security](architecture.md)
4. [API and events](contracts/v1.md)
5. [Work orders](work-orders.md)
6. [Acceptance and release runbook](acceptance.md)

## Decision register (approved D01–D12)
| ID | Recommended decision | Consequence |
|---|---|---|
| D01 | One SKU line per order, one location, seeded catalog, USD only; no storefront/catalog editing/fulfillment | Focus on financial and stock correctness. |
| D02 | Stripe hosted Checkout in sandbox, card only, immediate capture, one checkout attempt per order; expired/canceled orders require new order | Avoid collecting card data and avoid multiple live payment attempts. |
| D03 | 30-minute reservation; when checkout is possible or uncertain, retain inventory until provider proves no payment can succeed | Sacrifice availability during ambiguity rather than oversell. |
| D04 | Operator requests refund; separate finance approver approves exact amount/reason; pending requests hold refund capacity; reject/expire releases it | Real separation of duties, prevents concurrent excess refunds; seeded two-user walkthrough. |
| D05 | React/Vite/TypeScript, Express/Node/TypeScript, PostgreSQL, SQL migrations, one durable DB-backed worker; no separate broker | Familiar, explainable and proportionate. |
| D06 | Established OIDC (direct Google Accounts OIDC selected at W0; see w0-baseline.md), server-side opaque session with current membership checks; two synthetic tenants; one dedicated Stripe sandbox account, no Connect | App tenant isolation only; not multi-merchant live settlement. |
| D07 | GCP Cloud Run web/API plus scheduled bounded worker via Cloud Run Jobs and Cloud Scheduler, Cloud SQL, Secret Manager; one-minute cadence; confirm budget/region | No idle continuously running worker required; local continuous worker uses same engine. |
| D08 | No external refunds via Stripe Dashboard except explicit reconciliation tests; detect and freeze unexpected external financial activity | Avoid claiming control of actions outside the app. |
| D09 | Refunds do not restock; refund is financial adjustment, not return. | Explicit inventory semantics. |
| D10 | Controlled AI is separate post-v1 increment; requires its own approval before coding | V9 Applied AI claims remain unearned until separately verified. |
| D11 | Performance/accessibility/release targets as specified in acceptance.md; no live transactions or public open registration | Realistic quality evidence, not production scale claims. |
| D12 | Keep refund uncertainty conservative: automatic same-key retry only within 20h of first possible submission; after that read-only reconciliation and operator escalation | No automatic duplicate side effects beyond provider idempotency window. |

D01–D12 approved. Changes to shared contracts require architect review and a fixture update; consequential deviations require owner approval. W0 implementation decisions and verification evidence are recorded in [w0-baseline.md](w0-baseline.md).

## Release completion
First release ends when the full-stack V9 evidence and product gates are actually demonstrated on a clean deployed sandbox. No claim of existing implementation, accessibility certification, or production scale. Do not modify V9 or build other applications in this repo. AI evidence is a separate decision after v1.
## Owner approval and binding implementation clarifications — 2026-12-19
- W0 finalizes managed authentication provider, session implementation, executable shared contracts, exact dependency versions and deployment budget.
- Normal Checkout creation must be responsive: persist intent and job first, then attempt execution immediately within the request using the same fenced claim/runner as scheduled recovery. Bounded response; if unresolved return 202 and poll, no additional infrastructure.
- Revalidate lease ownership, immutable intent, current business eligibility, provider key and safe retry horizon before every external mutation. Stale workers must not dispatch after lost lease or safe horizon; reconcile instead.
- W3 delivers a high-fidelity working order-detail vertical slice first, with genuine product design and interaction quality, reviewed before propagating visual system across other screens.
- Essential correctness, security, reliability and accessibility gates remain mandatory; additional benchmarks, documentation and verification must be proportional to V9 evidence and employment value.
- Controlled AI remains a separate increment following deterministic refund verification. No scope expansion or reopened research.
- Maintain distinct branches, independent review, evidence and owner release approval. No implementation branch dispatch before W0 verified. 
