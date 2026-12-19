# Five-minute product walkthrough

Use the [README](../README.md) to start the local application. All names, products, payments and case descriptions in this walkthrough are synthetic. Separate browser profiles are essential: operator and finance use distinct sessions, not two roles on one account.

## 1 · Understand the merchant workspace (30 seconds)

Sign in as **Alex Morgan — operator**, Northstar Supply. The Orders screen contains distinct stock, payment and refund state columns. The seeded rows show draft, reserved, awaiting payment and paid orders; one has a requested refund, one a partial refund.

![Orders screen](screenshots/orders.png)

Open Inventory, inspect available, reserved and committed quantities, and return to Orders. Try search or one status filter. Switch to Cedar Workshop to see Alex's viewer membership; write actions disappear. Switch back to Northstar.

![Inventory screen](screenshots/inventory.png)

## 2 · Create and settle an order (90 seconds)

In Northstar, choose **+ New order**, Field bag, quantity 1. Review the $100 price and available stock; create the order. Reserve stock. The server confirms the reservation and decreases available units without yet committing them. Start checkout, open the simulated Checkout link and select **Confirm simulated payment**. No actual card details or Stripe call are involved. Return to the order and verify paid status, committed stock and $100 refundable balance. The activity timeline records the transitions.

[Actual order-detail screen](screenshots/order-detail.png) (full-page capture). The simulated provider drives the same worker and canonical state transitions used by the sandbox adapter.

## 3 · Request and independently approve a refund (90 seconds)

As Alex, choose Request refund, enter **30.00 USD**, reason Pricing correction and a synthetic explanation. Send the request. The payment remains captured; the request holds $30 of refundable capacity. No refund is yet settled.

In another browser profile, sign in as **Sam Rivera — finance**, open Refund approvals, find the new $30 request and open Review & approve. Inspect exact amount, requester, reason, held and remaining capacity; approve. Return to Alex's order, refresh if needed, and wait for the normal local worker to reconcile. The result should be captured $100, refunded $30, held $0, refundable $70, net paid $70. Stock remains committed. Finance can reject a separate request instead, releasing its hold.

![Refund approvals](screenshots/refund-approvals.png)

## 4 · Demonstrate controlled AI (90 seconds)

On the now-paid order, locate **AI-assisted refund analysis**. Enter a synthetic case such as “Documented USD 10 pricing correction for this order.” First analyze without attestation to demonstrate abstention. Then enter 10.00 USD, Pricing correction, attest that the terms are supported and Analyze case.

The panel shows a proposal with the exact amount, read evidence, policy version and expiry. It is explicitly labelled simulated model. Before confirmation there is no new refund or hold. Check the human confirmation box and Request proposed refund. Finance opens the $10 request and sees the immutable evidence in the approval dialog; approve separately. The ordinary worker settles the refund. For this walkthrough, total refunded becomes $40, held $0 and remaining refundable $60. A proposal cannot be reused or approved by its requester.

[Full AI proposal](screenshots/ai-proposal.png) · [Mobile layout](screenshots/mobile-proposal.png)

![Finance approval showing proposal evidence](screenshots/finance-approval.png)

## 5 · Show engineering evidence (30 seconds)

Open the [successful consolidated CI](https://github.com/gpower-crypto/commerceos/actions/runs/50506614462). Point out the actual PostgreSQL contention tests, response-loss and lease recovery, independent finance approval, 32 adversarial AI fixture cases, actual browser journeys and restore/rollback. The automated tests demonstrate simultaneous stock/refund conflicts, reload-safe retries and tenant denial without manually setting database state.

The complete [35-image accepted CI artifact](https://github.com/gpower-crypto/commerceos/actions/runs/50502503831/artifacts/17315656194) includes those conflict and mobile cases. The seven committed screenshots are durable, byte-verified selections from that artifact. For deeper technical discussion use the [interview guide](interview-guide.md). Never present local simulated outcomes as live provider or model results.
