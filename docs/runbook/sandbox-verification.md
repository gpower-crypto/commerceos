# Actual sandbox and Google identity verification — local only

No credentials are needed for ordinary integrated CI. Real Stripe and Google acceptance require configuration in the owner's accounts and local shell. Do not enable billing, provision Cloud Run/SQL, create public tunnels, use live keys, or paste secrets into chat/GitHub. Do not store secrets in this repo.

## 1. Dedicated Stripe sandbox
In the Stripe Dashboard account picker create/select an isolated sandbox. Obtain its account ID (acct_), sandbox secret key (sk_test_; never sk_live_), and a payment method configuration (pmc_) with card enabled and every other method (including wallets/Link) disabled. Keep the configuration unchanged while operations may be unresolved. The runtime preflight rejects inactive/live/non-card-only configurations and an account mismatch. A Stripe account restricted key needs all relevant read/create/expire/refund access; use only a sandbox key.
Install Stripe CLI v1.51.0 or later from https://docs.stripe.com/cli/install, authenticate to the intended sandbox, and run:
```sh
stripe listen --all-snapshot --forward-to http://127.0.0.1:4173/webhooks/stripe
```
Use its local signing secret (whsec_) in STRIPE_WEBHOOK_SECRET. Confirm the CLI/account's snapshot event API version matches 2026-12-16.endive; the handler deliberately rejects other versions. If necessary configure the dedicated sandbox/CLI's supported API version, not the live account. Do not bypass verification. See https://docs.stripe.com/webhooks#local-listener. Keep listener running throughout acceptance.

## 2. Google OAuth
Create a Web application OAuth client in https://console.cloud.google.com/auth/clients using a project without billable resources. Configure consent/audience and the intended distinct operator and finance test users. Authorized redirect URI: http://127.0.0.1:4173/auth/callback. The server requests only openid profile. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET in your local shell, APP_ORIGIN=http://127.0.0.1:4173. While API is stopped, run:
```sh
pnpm --filter @commerceos/api exec node scripts/identify-google.mjs
```
Open the printed authorization link locally, select the intended Google account, and record its verified subject. Repeat for the other identity. No user is automatically created. Set GOOGLE_OPERATOR_SUB and GOOGLE_FINANCE_SUB (different subjects); optional GOOGLE_VIEWER_SUB and GOOGLE_FOREIGN_SUB. Never substitute email for subject. Set SESSION_SECRET to at least 32 high-entropy characters; generate locally with node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))". Do not send secret output anywhere.

## 3. Start the candidate
Follow integrated-local.md. Use persistent compose.sandbox.yaml, migrate, seed explicitly, build, configure all runtime environment variables, then start API and worker in separate local shells. Sign in as operator and finance using distinct browser profiles. Confirm real Google login, unknown-account rejection, sign out, and subsequent unauthenticated access. Use a sandbox order: create 1 Field bag ($100), reserve, Checkout, pay using Stripe's published test card 4242 4242 4242 4242 with a future expiry and test CVC. Never enter real payment details. Confirm provider capture, committed inventory, request $30 refund and approve as finance. Check actual UI and provider dashboard.

## 4. Actual response-loss acceptance (A07)
For a dedicated sandbox order with confirmed $100 capture and no other refund, request a $30 refund. Stop the normal worker before finance approves; keep API and CLI running. Approve through finance UI (no direct DB mutation). Set SANDBOX_TENANT_ID, SANDBOX_ORDER_ID and SANDBOX_REFUND_ID (local UUIDs from application/DB, not secrets). Run:
```sh
COMMERCEOS_SANDBOX_VERIFY=1 node .runtime/apps/worker/src/sandbox-verify.js --drop-refund-response-once
```
This opt-in harness requires the selected, already approved, never-submitted job in the persistent local sandbox DB, obtains normal DB dispatch authorization, calls actual Stripe, deliberately discards its accepted response, checks that uncertainty and hold remain, then runs the normal canonical read job. It reports sanitized evidence only. It never creates a new approval, changes the amount/key, uses live mode or bypasses a lease. If provider settlement is pending, report incomplete; resume the normal worker, preserve the DB and verify again. Run read-only:
```sh
COMMERCEOS_SANDBOX_VERIFY=1 node .runtime/apps/worker/src/sandbox-verify.js
```
The read-only check validates canonical Checkout/PaymentIntent mapping, all refund pages, local/provider amounts and succeeded refund object identity. Capture actual sanitized outputs and relevant screenshots; no raw tokens, cardholder data, webhook bodies, secret keys or session cookies. A passing simulated-provider CI result or compiling this script is not actual sandbox evidence. No reset/deletion of unresolved data.
