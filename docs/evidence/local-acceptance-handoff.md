# Local acceptance handoff — 2026-12-19

Owner accepted integrated run 50502503831 as sufficient to conclude feature development. External Stripe, Google OAuth, actual model evaluation and cloud deployment deferred. No additional feature or optimization work is authorized.

## Accepted baseline and consolidation
- [Accepted run 50502503831](https://github.com/gpower-crypto/commerceos/actions/runs/50502503831), job 155828737300: success, 95/95 tests (57 core, 37 AI eval/DB, 1 AI browser), migration/restore and previous-runtime rollback, container build, frozen lock, credential scan, dependency audit; 24-case model eval dry-run only. [Actual screenshots](https://github.com/gpower-crypto/commerceos/actions/runs/50502503831/artifacts/17315656194).
- Exact original workstream heads: W1 2e8a108688cdc84b4b20cb63cc4d837382117c26; W2 5a05f3d33ff376a43b6da5f16768a4cb4cc000f5; W3 4e39b5f36fec2f3f14648299493e425534499aea; W4 8edf0def0ef86bda51e3c10ca5d8cb594528a14a; W6 590909ca001e2fd8777f2cc5bcd78a1287179d26.
- Consolidated source commit 35fe56d39260aa04e76d537bca60f1d20afab0fc (tree 56638ec9075b9ae64c6427ec753a2d92e7a847a2): 116 blobs verified path-by-path against union of exact accepted trees, W6 intentionally descends from W1; no other conflicting paths. All workstream histories retained. Subsequent changes are CI/handoff/operational documentation only. The acceptance PR records its exact final tested head and new CI run.
- Target branches unchanged: integration/v1 5ec128a53baa9415a67b3cea8298c0a75970edad; main 0a3f101bed6a645ce60586ff219890be426f10df. No target merge or deployment.

## Workflow consolidation
W0 bootstrap-only workflow no longer triggers on application PRs: isolated workstream branches lacked cross-branch dependencies. Preserve W0 historical run; all original substantive checks (frozen install, lint/types/tests/build, downstream compiled-contract import, exact Stripe SDK, audit, lock unchanged) are retained in integrated acceptance, plus actual PG/browser/restore/AI/image checks. New workflow tests complete checked-out source on PRs to integration/v1/main and pushes to those branches; no branch assembly. Historical failing runs cannot be rewritten. Original draft workstreams are superseded as integration vehicles, preserved for traceability. Review the consolidated PR instead. No test removed or threshold weakened.

## Local acceptance walkthrough
1. Start from exact verified revision in acceptance PR using root README; use no credentials. Confirm readiness and seeded roles; separate operator and finance browser profiles.
2. Create/reserve order, complete simulated Checkout, view committed stock and paid amounts. Verify inventory, order filters/pagination, role/tenant navigation and activity.
3. Request partial refund, confirm self-approval denied, finance review and approve/reject, inspect settled balances and activity. Test last-unit conflict and same-key retry evidence using automated fixtures.
4. On eligible paid order, enter documented synthetic case, exact amount/reason, attest evidence, analyze, review proposal, confirm once. Finance sees immutable evidence and approves via the same deterministic refund pipeline. Check abstention, stale proposal and unauthorized paths in eval/DB evidence.
5. Inspect desktop/mobile principal screens from actual CI artifact; independent manual keyboard/screen-reader/200% zoom visual review remains open. No claim of accessibility certification.

## Review and merge authority
Independent reviewer checks full consolidated source and acceptance evidence, records findings/disposition in [issue #14](https://github.com/gpower-crypto/commerceos/issues/14). No self-review claim. Owner must explicitly authorize exact reviewed head before a merge commit into integration/v1; preserve parent history for rollback. Do not squash/rebase away accepted workstream history. Main promotion is separate and deferred. GitHub reports both target branches unprotected and rulesets unavailable on current private plan; approval rule is procedural, not enforced by branch protection. No plan upgrade or repository visibility change authorized.

## Remaining external requirements
See [local sandbox](../runbook/integrated-local.md), [Stripe and Google verification](../runbook/sandbox-verification.md), [AI model evaluation](../ai/controlled-refunds.md), and [hosting mapping](../runbook/future-hosting.md). Actual external sandbox capture/refund, signed provider event resend, lost response and canonical reconciliation, Google OAuth with distinct real subjects, live-model synthetic-data quality/cost evaluation, managed DB compatibility, deployed scheduler/pickup and release smoke/rollback are not executed. Local simulation is not actual external evidence. No infrastructure spend; GitHub existing included runner usage not independently audited for billing/quota. No resume update or unsupported deployed/model claims.
