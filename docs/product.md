# Product and interaction specification (proposed)
CommerceOS is a merchant operations console, not a storefront. First release: one line item per order (quantity positive), one warehouse and currency, seeded synthetic catalog, create/select order, reserve stock, open hosted sandbox checkout, verify payment, request partial refund, independently approve, reconcile, inspect audit. No shipping, returns, restocking on refund, taxes, discount engine, analytics, live funds or real PII. Orders use fixed catalog price snapshot. No public sign-up; seeded memberships. 

## Users and permissions
All permissions scoped to selected tenant; no membership means 404 for a resource or tenant. Viewer can read orders/inventory/refunds/activity. Operator also creates orders, reserves/releases before checkout, starts checkout, requests refund, withdraws own unapproved request. Finance approver can read, approve/reject requested refunds not created by self, and request read-only reconciliation; cannot mutate stock or start checkout unless separately assigned operator role. Memberships can carry multiple roles; separation applies to actor ID, not role. No admin console in v1; provisioning through audited deployment procedure. Reconciliation worker is trusted service identity, not a user. All sessions can log out and switch allowed tenant; cache purged and in-flight requests ignored on switch.
 
## Journey and state presentation
| Stage | Operator sees | Allowed action / outcome |
|---|---|---|
| Orders list | Order ID, SKU, quantity, total, stock/payment/refund independent states, updated time; filters and needs-attention view | New order or open row; stable cursor pagination. |
| New/draft | SKU, availability advisory, unit price, total and currency | Create order; reserve after review; server determines availability. |
| Reservation active | Quantity held, remaining available, deadline UTC/local, timeline | Start checkout or cancel if not started; expiry timer is advisory only. |
| Reservation conflict | Inline “Only 0 units available; requested 1. No stock reserved.” Latest availability; focus error summary | Refresh or return to orders; create new order if different quantity. No optimistic stock deduction. |
| Checkout starting | “Preparing sandbox payment”; no duplicate action; background status | Reopen order, poll; link when ready. |
| Checkout open | “Awaiting payment”; payment link, hold deadline | Open hosted sandbox checkout; cancel requests provider expiry rather than release. |
| Payment verifying/uncertain | “Payment not yet confirmed. Stock stays reserved while we check.” last checked, next check, reference | No second checkout, no refund, no manual mark-paid. Finance can request reconciliation. |
| Paid | Amount, paid date, committed stock, provider reference, refundable balance | Request refund; no restock. |
| Refund request | Amount input decimal USD, reason, remaining balance and confirmation of no stock return | Submit once; creates held amount, not money movement. |
| Awaiting approval | Requester, exact amount/reason, held/remaining amounts | Operator can withdraw own request; finance reviews and approves/rejects with comment; requester cannot approve own. |
| Refund approved/submitting | “Approved — queued for Stripe” or “Sending to Stripe”; stable operation reference | Read status; no second submission. |
| Provider pending or unknown | “Refund pending” vs “We cannot yet confirm whether Stripe received it. Funds remain held.” Timestamp, last check, next step | Reconcile read-only; no fresh refund on same payment while ambiguous. |
| Refund succeeded | Refunded amount, total paid, remaining refundable, net paid; receipt ref; timeline | Further approved refund within capacity if no uncertainty. |
| Failed/rejected/expired | Distinguish proven failure from uncertainty; show reason, released capacity if authoritative | New request allowed only after definitive outcome and fresh state. |
| Needs review | Provider mismatch or aged unknown; clear “Do not retry payment/refund”; operation ref and last observed fact | Finance triggers read-only check; escalation per runbook; no arbitrary state override. |
| Unauthorized | Generic access denial, no leaked tenant or amounts; same-tenant read-only controls explained | Return to authorized list; logout if session expired. |

## Wireframes — structural proposal (not built UI)
Desktop ≥1024 px: 216 px left rail; main max readable width 1440; detail two-column 2:1; no dashboard KPIs unrelated to work.
```text
┌ CommerceOS       ┬ Northstar Supply ▾      Sandbox     Operator ▾ ┐
│ Orders       ●   │ Orders                           + New order   │
│ Inventory        │ [Search order/SKU] [Status ▾] [Needs attention] │
│ Refund approvals │ Order     Product       Stock     Payment      │
│                  │ CO-1042   Field bag ×1   Reserved  Awaiting     │
│                  │ CO-1041   Field bag ×1   Committed Paid         │
│                  │ CO-1040   Field bag ×1   Conflict  Not started     │
│                  │ Showing 1–25                    Next ›          │
└──────────────────┴───────────────────────────────────────────────┘
┌ Orders / CO-1041 ──────────────────────────────────────────────────┐
│ CO-1041          Paid · Stock committed        Request refund      │
│ Field bag ×1     $100.00                                           │
│ ┌ Order & stock ────────────────┐ ┌ Financial summary ────────────┐│
│ │ SKU BAG-01     1 committed    │ │ Paid                 $100.00  ││
│ │ Location       Main warehouse │ │ Refunded              $30.00  ││
│ │ Availability   12             │ │ Held                   $0.00  ││
│ └───────────────────────────────┘ │ Available to refund   $70.00  ││
│ Activity                           │ Net paid              $70.00  ││
│ 14:03  Refund confirmed  $30.00    └───────────────────────────────┘│
│ 14:02  Approved by Finance          Refunds: RF-... · Succeeded    │
│ 13:45  Payment confirmed            Provider reference / Copy      │
└────────────────────────────────────────────────────────────────────┘
┌ Refund request ───────────────────────────────────┐
│ Paid $100.00  Available $70.00                     │
│ Amount USD [ 30.00 ]   Reason [ Pricing correction]│
│ No stock will be returned. Finance approval needed.│
│ [Cancel]                            [Send request]│
└───────────────────────────────────────────────────┘
┌ Refund approvals ──────────────────────────────────────────────────┐
│ Awaiting review (2)    [Search]                                    │
│ RF-27 / CO-1041   $30.00 · Pricing correction · Alex                │
│ Requested 14:00 | Available before request $100 | Held $30         │
│ [Open order]        [Reject]       [Review and approve $30.00]     │
└────────────────────────────────────────────────────────────────────┘
```
Inventory screen: SKU / product / on hand / reserved / available / committed lifetime; quantity labels, link to matching orders; no edit controls. Mobile 360–767: compact header, nav sheet with accessible button, order rows become labelled cards; no hidden financial amounts, detail sections stack, action within document flow, full-width modal with scrollable content and sticky actions that cannot cover focus. Tablet collapses rail and retains two columns only if content fits. At 320 CSS px no horizontal document scroll; tabular content may use labelled scroll region if necessary.
 
## Design language
Working identity “CommerceOS”: warm neutral background #F6F7F5, white panels #FFFFFF, charcoal ink #182825, subdued text #50625D, primary deep teal #125C50, borders #D5DEDA, amber #8A5100, red #A12632, green #176B45. Validate contrast in actual combinations; use icons and text with status color, never color alone. System sans or one licensed font (Inter optional); tabular figures, 14px body minimum, 12px supplemental, 20–28px headings; 4/8/12/16/24/32 spacing, restrained 6–8px radius, no decorative gradients. Focus ring 2px contrasting plus offset. Consistent currency formatting USD and explicit timezone on history. Primary button is contextual next action, no meaningless charts. Shopify inspires order detail/timeline, Stripe financial uncertainty, Linear contextual navigation, Ramp distinct approval responsibility. No copied UI. Components: AppShell/TenantSwitcher, DataTable/OrderCard, StatusLabel, Money, ActivityTimeline, SummaryPanel, InlineNotice, EmptyState, ErrorSummary, FormField, Dialog, Toast/live region, Skeleton, Pagination. Use tested accessible dialog/menu primitives (Radix or equivalent) rather than custom focus traps; native table and links, no grid semantics unless interactive grid needed.

## Frontend architecture and interaction
React/Vite, TypeScript, React Router, TanStack Query, schema-backed form validation, Tailwind or CSS tokens (choose once W0). Query keys include tenant; URL owns filters/sort/cursor; local forms own draft; derived server state never duplicated in global store. Route loader or query handles auth; 401 clears session data, 403 same-tenant permission, 404 generic missing. Abort/ignore stale queries; keep prior list while refetch but label it updating. Mutations use same idempotency key across retry, preserve form on transport error and show “checking request”; don't optimistic-update money/stock. Invalidate order/list/inventory/approval queries on commit; poll relevant pending order every 5s while visible, back off to 15s on network issues; refetch on reconnect/focus, stop when settled. Show last-confirmed data and offline status. HTTP errors parse shared envelope; map known codes to specific next action, fallback correlation ID. Disable duplicate clicks but server remains authoritative. URL deep links and back navigation preserve list position/filter. Load skeleton, empty with action, no results reset filters, inline failure with retry, not blanket toast. Screen reader status via polite live region, urgent errors role=alert, focus first invalid field or error heading; dialogs restore opener focus, Escape cancels pre-submit, closing after submit does not cancel server work. Keyboard Tab/Shift+Tab/Enter/Space/Escape all flows; no shortcut required, optional single-key shortcut only if disableable. No animation essential; reduced motion. Test 200% zoom, 320 CSS px reflow, 24×24 CSS px minimum targets with WCAG exceptions, 44px preferred, contrast ≥4.5:1 text/3:1 large and UI boundaries, visible unobscured focus, manual screen reader. Use acceptance.md for evidence.