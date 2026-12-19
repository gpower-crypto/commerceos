# Engineering architecture

CommerceOS is a modular TypeScript application with a single authoritative PostgreSQL database. The web console and API are separated logically; the current local runtime serves the built UI from the API. A separate worker process executes the same durable operation engine as bounded immediate Checkout dispatch. The application is intentionally small enough to explain and reproduce.

## System boundaries

```mermaid
flowchart TB
  subgraph Browser
    UI["React + TanStack Query + Radix"]
  end
  subgraph Application
    HTTP["Express routes + opaque session"]
    CMD["Domain commands"]
    RD["Tenant-scoped read models"]
    AI["Read tools + proposal gate"]
    JOB["Durable runner"]
    AD["Stripe adapter"]
  end
  DB[("PostgreSQL: stock, orders, payment/refund, receipts, sessions, jobs, inbox, audit, proposals")]
  UI --> HTTP
  HTTP --> CMD
  HTTP --> RD
  HTTP --> AI
  CMD --> DB
  RD --> DB
  AI --> RD
  AI -->|"Human confirms via command"| CMD
  AI <-->|"Bounded structured model response"| MODEL["Optional model transport"]
  HTTP -->|"Immediate fenced claim"| JOB
  DB <-->|"Claim, authorize, reconcile"| JOB
  JOB --> AD
  AD <-->|"HTTPS / canonical reads"| STRIPE["Stripe sandbox"]
  STRIPE -->|"Raw signed webhook"| HTTP
  HTTP -->|"Durable inbox before 2xx"| DB
  GOOGLE["Google OIDC"] <-->|"Authorization code, PKCE"| HTTP
```

In local review, external identities, Stripe and model are simulated behind their interfaces. All authoritative state changes still pass through PostgreSQL-backed commands and the worker. Real integrations are implemented, but external verification and deployment are deferred.

## 1 · Stock and financial invariants

The data model deliberately separates order status, reservation state, payment state and refund state. Money is integer USD minor units; stock is integer quantity. Prices are snapshotted when orders are created. A refund is not a stock return.

- Reserve under order and inventory row locks; reject if available quantity is insufficient. The last-unit race is demonstrated with real PostgreSQL lock barriers over 25 rounds. No optimistic UI deduction.
- Refund request locks the relevant aggregate and holds capacity before approval: refunded + held must not exceed captured; captured cannot exceed order payment amount. Multiple requests compete for the same capacity. A separate actor approves exact terms; submitting refunds serialize.
- Release inventory only before any provider dispatch is possible or when canonical no-payment evidence proves the Checkout cannot succeed. Commit stock once on exact confirmed capture. Ambiguous state sacrifices short-term availability for correctness.
- A definitive failed/canceled refund releases capacity; a pending or unknown refund retains it. External contradictory financial activity freezes the aggregate rather than silently fabricating balance changes.

Relevant code: [reserve.ts](../packages/db/src/reserve.ts), [commerce.ts](../packages/db/src/commerce.ts), [SQL migrations](../packages/db/migrations), [transaction.ts](../packages/db/src/transaction.ts).

## 2 · Checkout and asynchronous recovery

```mermaid
sequenceDiagram
  actor O as Operator
  participant A as API
  participant D as PostgreSQL
  participant W as Worker
  participant S as Stripe
  O->>A: Start Checkout (idempotency key)
  A->>D: Atomic intent, job, receipt
  A->>W: Bounded immediate claim
  W->>D: Claim + authorize immutable dispatch
  W->>S: Create Checkout (stable provider key)
  alt Provider response observed
    S-->>W: Canonical observation
    W->>D: Fenced apply + audit
    A-->>O: Accepted; UI refetches
  else Response lost or unavailable
    W->>D: Preserve hold, mark uncertain / reconcile
    A-->>O: Accepted; UI polls
    W->>S: Read canonical objects/pages
    S-->>W: Authoritative state
    W->>D: Fenced apply or retain uncertainty
  end
  S->>A: Signed webhook (duplicate possible)
  A->>D: Persist unique inbox + work
  A-->>S: 2xx only after durable write
  W->>S: Read canonical state
  W->>D: Apply if current revision and terms match
```

There is no distributed database/Stripe transaction. Durable intent and idempotent execution bridge that boundary. The DB command receipt binds tenant, actor, route, key and normalized body hash; replay returns the original receipt, while a changed body is rejected. The browser retains the original key/body in tab-scoped storage across reload after a lost response.

Jobs use `FOR UPDATE SKIP LOCKED`, a lease token and bounded eligibility checks. An expired lease can be reclaimed; an old worker cannot apply or dispatch with a stale permit. Provider mutations have stable immutable operation parameters and keys. After an ambiguous first possible send, retry only after complete canonical read-back, within the conservative 20-hour horizon. Beyond it, use read-only reconciliation and escalation. Never generate a new provider key merely because the response was lost.

A signed webhook is a hint, not financial truth. Verify raw body, signature, account context, sandbox mode and pinned event version; persist uniquely and enqueue. The runner retrieves provider state, checks mapping, amount, currency, metadata and revision. Duplicate/out-of-order events converge through the same state machine. Poison or mismatched work is quarantined and known contradictory aggregates frozen.

Relevant code: [runner.ts](../apps/worker/src/runner.ts), [durable.ts](../packages/db/src/durable.ts), [provider.ts](../packages/contracts/src/provider.ts), [stripe-provider.ts](../apps/worker/src/stripe-provider.ts), [webhook.ts](../apps/worker/src/webhook.ts).

## 3 · Refund and controlled AI boundaries

```mermaid
flowchart TD
  P["Paid and confirmed order"] --> R["Operator refund request"]
  P --> C["Attested synthetic case"]
  C --> T["Two scoped read tools"]
  T --> V{"Exact evidence and policy match?"}
  V -->|No| X["Abstain: no financial effect"]
  V -->|Yes| Q["Immutable expiring proposal"]
  Q --> H["Operator confirms exact fingerprint"]
  H --> R
  R --> B["Capacity held / requested"]
  B --> F{"Independent finance decision"}
  F -->|Reject or expiry| L["Release hold"]
  F -->|Approve| J["Durable operation + worker"]
  J --> S{"Canonical provider result"}
  S -->|Succeeded| K["Held to refunded"]
  S -->|Proven failure| L
  S -->|Pending / unknown| U["Keep hold; reconcile"]
  S -->|Contradiction| Z["Freeze for review"]
```

The AI model can select only `get_order` and `get_refund_policy` and return schema-validated proposal or abstention. The server scopes the order; the model cannot choose a foreign record or invoke a mutation. Attested facts are operator-supplied, not verified real-world documentation. Deterministic checks compare exact amount, reason, currency, policy and source IDs. State revalidation after inference rejects stale context. Valid proposals store a fingerprint bound to tenant/actor/order/payment revisions/terms/evidence/expiry. Operator confirmation consumes it once in the same transaction as the existing refund request; finance approval and durable execution are unchanged.

This design intentionally does not build an agent framework or delegate authorization to an LLM. The versioned 32-case adversarial simulation checks missing/fabricated evidence, mutated amounts, unauthorized tool plans, provider/model failures and no unauthorized financial changes. The separate 24-case live-model evaluation is prepared but unexecuted. Real inference is off by default.

Relevant code: [engine.ts](../apps/api/src/ai/engine.ts), [service.ts](../apps/api/src/ai/service.ts), [model.ts](../apps/api/src/ai/model.ts), [006_ai_proposals.sql](../packages/db/migrations/006_ai_proposals.sql), [evals](../tests/evals).

## 4 · Identity, frontend and operational design

Google OIDC code/PKCE/state/nonce; allowlisted issuer/subject and current active membership. Server-side sessions, secure host-only cookies for HTTPS, idle/absolute expiry, atomic callback-state consumption, rotation, logout and CSRF/origin validation. All domain reads and commands check tenant and current roles; client-visible capabilities are convenience, not authorization. Composite keys prevent cross-tenant relational linkage. Runtime DB role is separated from migration owner; activity is append-only.

React query keys include tenant and resource; URL owns filters/cursors; server state is authoritative. Stable keyset pagination, tenant-scoped grouped summaries, explicit loading/error/uncertainty, accessible dialogs and keyboard paths. Local test coverage includes Chromium/Firefox, 320px reflow and axe checks. Manual screen-reader/zoom and independent review are still outstanding, not a claimed accessibility certification.

Migration registry with lock/hash, additive migrations, actual PostgreSQL backup/restore into separate databases and previous compiled runtime recovery without new provider mutations. CI builds a non-root image, scans for high-confidence credentials and checks pinned dependencies.

Relevant code: [identity.ts](../apps/api/src/identity.ts), [app.ts](../apps/api/src/app.ts), [reads.ts](../packages/db/src/reads.ts), [pagination.ts](../packages/db/src/pagination.ts), [live.tsx](../apps/web/src/live.tsx), [migration scripts](../packages/db/scripts), [recovery test](../tests/deploy/recovery.test.ts).

## 5 · Trade-offs and evidence limits

| Decision | Why | Cost / limitation |
| --- | --- | --- |
| PostgreSQL-backed queue | One transactional source for work and state; simple recovery | Polling and lock load; not designed for unbounded throughput |
| Stable-key retries + canonical reads | Avoid duplicate external effects under ambiguity | Holds may remain for a long time; explicit review required |
| One SKU, USD, one Checkout attempt | Concentrate on stock/payment correctness | No multi-line orders, tax, fulfillment or multi-currency |
| Separate finance authorization | Exact, auditable financial decision | More operator steps; no automatic refunds |
| Model as proposal-only | Deterministic money and authorization boundary | Model cannot execute work; quality must be externally evaluated |
| Same-origin local UI/API | Simpler sessions and CSRF contract | Future split hosting must preserve cookie/header routing |

The [verified evidence](evidence/local-acceptance-handoff.md) is from real local PostgreSQL and browser tests with simulated external systems. No production uptime, live settlement, cloud deployment, compliance or actual-model quality claim. The [future hosting mapping](runbook/future-hosting.md) is planning only; the existing architecture is retained.
