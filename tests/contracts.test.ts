import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { OrderDetail, Money, RequestRefund, CreateOrder, Job, InboxEvent, Payment, Inventory, ApprovalTerms, canonicalApproval, dispatchWindow, SAFE_RETRY_MS, DISPATCH_MARGIN_MS, OrdersQuery, ApproveRefund, ProviderObservation } from "../packages/contracts/src/index.js";
import { ids, orders, approvalTerms, fingerprint, inventory, job, event, refundObservation, errors } from "./fixtures/commerce.js";
describe("shared v1 contracts",()=>{
 it("parses all operator states",()=>{for(const order of Object.values(orders))expect(OrderDetail.safeParse(order).success).toBe(true);expect(Object.keys(orders).length).toBeGreaterThanOrEqual(18)});
 it("rejects floats, negatives, excess and foreign currency",()=>{for(const amount of [1.1,-1,100000001,NaN])expect(Money.safeParse(amount).success).toBe(false);expect(RequestRefund.safeParse({amountMinor:1,reason:"OTHER",note:"x",currency:"EUR"}).success).toBe(false)});
 it("rejects body-controlled tenant, unknown fields and missing values",()=>{expect(CreateOrder.safeParse({skuId:ids.sku,quantity:1,tenantId:ids.foreignTenant}).success).toBe(false);expect(CreateOrder.safeParse({skuId:ids.sku,quantity:0}).success).toBe(false);expect(ApproveRefund.safeParse({fingerprint:"sha256:example"}).success).toBe(false)});
 it("rejects invalid derived balances and stock",()=>{expect(Payment.safeParse({...orders.paid.payment,heldMinor:10001}).success).toBe(false);expect(Inventory.safeParse({...inventory,reserved:2}).success).toBe(false);expect(OrderDetail.safeParse({...orders.paid,totalMinor:9999}).success).toBe(false)});
 it("rejects live events and unscoped resource jobs",()=>{expect(InboxEvent.safeParse({...event,livemode:true}).success).toBe(false);expect(Job.safeParse({...job,tenantId:null}).success).toBe(false);expect(ProviderObservation.safeParse({...refundObservation,livemode:true}).success).toBe(false)});
 it("binds approval exact fields and stable ordering",()=>{expect(ApprovalTerms.safeParse(approvalTerms).success).toBe(true);const expected=JSON.stringify(["commerceos/refund-approval/v1",ids.tenant,ids.order,ids.payment,ids.refund,3000,"USD","PRICING_CORRECTION","Price adjustment",ids.operator,1,"2026-12-20T10:00:00.000Z"]);expect(canonicalApproval(approvalTerms)).toBe(expected);expect(fingerprint).toBe("sha256:"+createHash("sha256").update(expected).digest("hex"));expect(canonicalApproval({...approvalTerms,amountMinor:3001})).not.toBe(expected)});
 it("validates cursor query and known conflict examples",()=>{expect(OrdersQuery.parse({}).limit).toBe(25);expect(OrdersQuery.safeParse({limit:"101"}).success).toBe(false);expect(errors.stock.error.code).toBe("STOCK_CONFLICT")});
});
describe("dispatch window arithmetic only (not DB lease authority)",()=>{
 const first=1_000_000, timeout=10_000;
 it("requires sufficient lease",()=>{expect(dispatchWindow({nowMs:first,firstPossibleSubmitMs:first,leaseUntilMs:first+120000,timeoutMs:timeout})).toBe(first+120000-DISPATCH_MARGIN_MS-timeout);expect(dispatchWindow({nowMs:first,firstPossibleSubmitMs:first,leaseUntilMs:first+timeout,timeoutMs:timeout})).toBeNull()});
 it("rejects horizon boundary and clock reversal",()=>{const cutoff=first+SAFE_RETRY_MS-DISPATCH_MARGIN_MS-timeout;expect(dispatchWindow({nowMs:cutoff,firstPossibleSubmitMs:first,leaseUntilMs:cutoff+120000,timeoutMs:timeout})).toBeNull();expect(dispatchWindow({nowMs:first-1,firstPossibleSubmitMs:first,leaseUntilMs:first+120000,timeoutMs:timeout})).toBeNull()});
});
