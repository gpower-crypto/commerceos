# Future hosting — GCP + Vercel + Supabase (planning only)

Owner selected these platforms on 2026-12-19. This refines the **deployment mapping** of the approved architecture (D07); Supabase PostgreSQL replaces the planned Cloud SQL component, and Vercel hosts the web build. No local runtime or product scope changes; no account setup, billing, provisioning, deployment, Terraform apply, provider calls or cost assumptions authorized. Verify plan terms and costs before any future action.

## Responsibilities
| Platform | Intended responsibility | Compatibility boundary |
|---|---|---|
| Vercel | Static React/Vite build from the same revision, CDN and public HTTPS application origin | Build from monorepo root with pinned Node/pnpm and `pnpm --filter @commerceos/web exec vite build`; publish `apps/web/dist`. Use SPA fallback for UI routes; route API/auth paths to Cloud Run before fallback. No database/service secrets in browser or VITE_* variables. |
| Google Cloud Platform | Cloud Run API container, same image for bounded worker job (`--worker-once`), Cloud Scheduler invocation, Secret Manager, logs and metrics | Express API remains authority. Cloud Run HTTPS service listens on PORT/HOST; scheduled job is private with narrow service account and run-invoker permissions. Never run a permanent background worker inside request-based API lifecycle. No broker added. |
| Supabase | Managed PostgreSQL for orders, inventory, payments, refunds, jobs, inbox, audit, sessions, AI proposals | Use PostgreSQL protocol, not frontend Data API or Supabase Auth; keep Google OIDC and application membership/CSRF. Migrations remain sole schema authority. Separate migration-owner and restricted runtime login. |

## Same-origin API and identity
Proposed browser origin: the stable Vercel production HTTPS hostname (or approved custom domain). Use external rewrites for `/api/:path*` and `/auth/:path*` to Cloud Run; keep direct navigation `/orders/:id`, `/inventory`, `/refunds` on SPA. Set `APP_ORIGIN` to exact public browser origin. Register Google callback at that origin + /auth/callback. Stripe hosted Checkout returns to the same public order URL. Prefer direct Stripe webhook to the Cloud Run HTTPS origin at /webhooks/stripe, pinned sandbox event version, exact raw body and signature. Never pass webhook through SPA fallback or a body-transforming proxy.

Preserve HTTP-only, Secure, SameSite=Lax, host-only __Host-cos.sid cookies and exact Origin/CSRF checks. Verify Set-Cookie, callback redirect, session rotation, logout, request body, request IDs and no-store survive proxying. Verify trusted proxy topology; current Express trust proxy setting assumes one trusted hop, and direct Cloud Run access must not permit spoofed forwarded headers or a bypass of browser-origin protections. Do not loosen CORS, CSP, cookie or CSRF protections to make hosting work. Apply equivalent CSP/HSTS/no-frame/referrer headers to Vercel static UI (API already sets security headers). No caching of auth, API, financial state or sensitive replies. Use stable origin, not arbitrary preview domains; verify actual routing and headers before approval. If rewrites cannot preserve this contract, use the existing same-origin Cloud Run-served UI until a reviewed solution is approved.

## PostgreSQL compatibility
Use a compatible managed PostgreSQL version (local verified against 16; rehearse actual managed version and all six migrations). For long-lived API/worker pools and migration advisory locks use direct TLS connection where reachable, otherwise Supavisor **session-mode** IPv4 pooler (5432). Avoid transaction-mode pooler for migrations/session-scoped advisory locks and unverified runtime semantics. Require certificate verification, no insecure TLS override. Confirm direct IPv6 reachability or session-pooler support for dedicated roles; test actual pool sizing, max Cloud Run instances, job concurrency and managed connection limits. Keep API and worker in nearby regions; verify inter-provider egress/latency.

Current role-provisioning helper intentionally targets local loopback sandbox; do not bypass that guard. Prepare a reviewed hosted least-privilege equivalent for managed roles, schemas and grants, including explicit function EXECUTE, sessions, read-only identity tables, append-only audit, single-use proposal consumption, and migration-owner separation. Inspect default grants, revoke anon/authenticated/public access to business tables and security-definer functions; disable or restrict Supabase Data API exposure. Browser never receives PostgreSQL credentials or service-role keys. Verify tenant denial, row locks, SKIP LOCKED, advisory locks, triggers, sessions, transaction rollback and restore against actual managed configuration. No RLS rewrite or Supabase Auth migration implied.

## Operational acceptance before deployment
- Build identical revision for API, worker and Vercel assets; set commit label; migrate additively with owner credentials, run readiness, keep previous image/build and backup, test rollback without dropping unresolved financial state. Check managed backups/restore availability and plan limits.
- Schedule bounded Cloud Run job approximately every minute only after budget and actual pickup/lease timing verified. Scheduler service identity only invokes job; worker identity only reads necessary secrets. Bound concurrency and retries; retain PG lease/token fences and canonical provider read-back. Verify actual pickup SLA, alert on lag, aged uncertainty and quarantine; logs sanitized.
- Use HTTPS, exact Google callback, separate Stripe sandbox and credentials, Secret Manager for server-only secrets, no secret values in Vercel frontend. Keep AI off by default; enable real transport only after explicit synthetic-data evaluation and cost approval.
- Confirm platform eligibility, resource quotas, networking, backups, egress, scheduled invocations, secrets and logging costs. Free tier is not a guaranteed zero bill. Vercel plan must allow intended portfolio use. No paid IPv4 add-on or billing enablement by implication.
- Run deferred real Google/Stripe/model and deployment gates from the linked runbooks. Record actual endpoints, revision, results, cost approval, restore/rollback evidence and independent review before promotion. Local evidence remains valid only for local configuration.

## Official references (checked 2026-12-19)
- Cloud Run service/job model: https://docs.cloud.google.com/run/docs/resource-model
- Cloud Run scheduled jobs: https://docs.cloud.google.com/run/docs/execute/jobs-on-schedule
- Cloud Run job secrets: https://docs.cloud.google.com/run/docs/configuring/jobs/secrets
- Vercel external-origin rewrites: https://vercel.com/docs/routing/rewrites
- Supabase connections and session pooler: https://supabase.com/docs/guides/database/connecting-to-postgres
- Supabase connection limits: https://supabase.com/docs/guides/database/connecting-to-postgres/pooling-and-limits

These are compatibility requirements, not an executed hosting configuration.
