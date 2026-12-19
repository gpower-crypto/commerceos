import { OrderDetail, Inventory, RefundSummary, InboxEvent, Job, Receipt, Session, ApiError, ProviderObservation } from "../../packages/contracts/src/index.js";
export const ids = {
 tenant:"10000000-0000-4000-8000-000000000001", foreignTenant:"10000000-0000-4000-8000-000000000002",
 operator:"20000000-0000-4000-8000-000000000001", finance:"20000000-0000-4000-8000-000000000002", viewer:"20000000-0000-4000-8000-000000000003", foreignUser:"20000000-0000-4000-8000-000000000004",
 sku:"30000000-0000-4000-8000-000000000001", order:"40000000-0000-4000-8000-000000000001", competingOrder:"40000000-0000-4000-8000-000000000002",
 reservation:"50000000-0000-4000-8000-000000000001", payment:"60000000-0000-4000-8000-000000000001", refund:"70000000-0000-4000-8000-000000000001",
 operation:"80000000-0000-4000-8000-000000000001", job:"90000000-0000-4000-8000-000000000001", lease:"a0000000-0000-4000-8000-000000000001", command:"b0000000-0000-4000-8000-000000000001",
} as const;
export const now="2026-12-19T10:00:00Z", holdExpiry="2026-12-19T10:30:00Z", approvalExpiry="2026-12-20T10:00:00Z";
export const seed = {tenants:[{id:ids.tenant,name:"Northstar Supply"},{id:ids.foreignTenant,name:"Cedar"}],users:[{id:ids.operator,tenantId:ids.tenant,role:"operator",name:"Alex"},{id:ids.finance,tenantId:ids.tenant,role:"finance",name:"Sam"},{id:ids.viewer,tenantId:ids.tenant,role:"viewer",name:"Taylor"},{id:ids.foreignUser,tenantId:ids.foreignTenant,role:"operator",name:"Jordan"}],catalog:{id:ids.sku,tenantId:ids.tenant,code:"BAG-01",name:"Field bag",unitPriceMinor:10000,currency:"USD",onHand:1},draftOrders:[{id:ids.order,quantity:1},{id:ids.competingOrder,quantity:1}]} as const;
export const approvalTerms={tenantId:ids.tenant,orderId:ids.order,paymentId:ids.payment,refundId:ids.refund,amountMinor:3000,currency:"USD",reason:"PRICING_CORRECTION",note:"Price adjustment",requesterId:ids.operator,policyVersion:1,expiresAt:approvalExpiry} as const;
// Fixed vector independently computed from normalized canonical terms; browser-safe fixture.
export const fingerprint="sha256:2b52c32b4eb462e9821261b0ae235046061c779fbe02fd6e10adff2685d1e6c7";
const attention={code:"REFUND_UNKNOWN",message:"Checking whether Stripe received the refund.",since:now};
const baseRefund={id:ids.refund,amountMinor:3000,currency:"USD",reason:"PRICING_CORRECTION",note:"Price adjustment",requester:{id:ids.operator,name:"Alex"},approver:null,approvalFingerprint:null,expiresAt:approvalExpiry,operationId:null,providerReference:null,lastCheckedAt:null,nextCheckAt:null,attention:null} as const;
const baseOrder={id:ids.order,number:"CO-1041",version:1,status:"DRAFT",sku:{id:ids.sku,code:"BAG-01",name:"Field bag"},quantity:1,unitPriceMinor:10000,totalMinor:10000,currency:"USD",reservation:null,payment:null,refunds:[],capabilities:{reserve:true,cancel:true,startCheckout:false,requestRefund:false,reconcile:false},attention:null,updatedAt:now} as const;
const reserved={id:ids.reservation,status:"ACTIVE",expiresAt:holdExpiry,quantity:1} as const;
const payment={id:ids.payment,status:"SUCCEEDED",capturedMinor:10000,refundedMinor:0,heldMinor:0,refundableMinor:10000,netPaidMinor:10000,providerReference:"pi_fixture",reviewRequired:false,checkoutUrl:null,lastCheckedAt:now,nextCheckAt:null} as const;
const paid={...baseOrder,status:"PAID",version:5,reservation:{...reserved,status:"COMMITTED"},payment,capabilities:{reserve:false,cancel:false,startCheckout:false,requestRefund:true,reconcile:false}} as const;
const approved={...baseRefund,status:"APPROVED",approver:{id:ids.finance,name:"Sam"},operationId:ids.operation} as const;
const held={...payment,heldMinor:3000,refundableMinor:7000};
const pendingOrder={...baseOrder,status:"PAYMENT_PENDING",reservation:reserved,capabilities:{reserve:false,cancel:true,startCheckout:false,requestRefund:false,reconcile:false}};
const starting={...payment,status:"STARTING",capturedMinor:0,refundableMinor:0,netPaidMinor:0,providerReference:null,lastCheckedAt:null,nextCheckAt:now};
export const orders={
 draft:OrderDetail.parse(baseOrder),
 conflict:OrderDetail.parse({...baseOrder,attention:{code:"STOCK_CONFLICT",message:"Only 0 units available.",since:now}}),
 reserved:OrderDetail.parse({...baseOrder,status:"RESERVED",reservation:reserved,capabilities:{...baseOrder.capabilities,reserve:false,startCheckout:true}}),
 starting:OrderDetail.parse({...pendingOrder,payment:starting}),
 awaiting:OrderDetail.parse({...pendingOrder,payment:{...starting,status:"AWAITING_PAYMENT",checkoutUrl:"https://checkout.stripe.com/c/pay/cs_test_fixture"}}),
 verifying:OrderDetail.parse({...pendingOrder,payment:{...starting,status:"VERIFYING"},reservation:{...reserved,status:"CLOSING"},attention:{code:"PAYMENT_UNCERTAIN",message:"Stock stays reserved while we check.",since:now}}),
 expired:OrderDetail.parse({...baseOrder,status:"EXPIRED",reservation:{...reserved,status:"RELEASED"},capabilities:{reserve:false,cancel:false,startCheckout:false,requestRefund:false,reconcile:false}}),
 paid:OrderDetail.parse(paid),
 requested:OrderDetail.parse({...paid,payment:held,refunds:[{...baseRefund,status:"REQUESTED"}]}),
 approved:OrderDetail.parse({...paid,payment:held,refunds:[approved]}),
 submitting:OrderDetail.parse({...paid,payment:held,refunds:[{...approved,status:"SUBMITTING"}]}),
 pending:OrderDetail.parse({...paid,payment:held,refunds:[{...approved,status:"PENDING",providerReference:"re_fixture",nextCheckAt:now}]}),
 unknown:OrderDetail.parse({...paid,payment:held,refunds:[{...approved,status:"UNKNOWN",attention,nextCheckAt:now}],attention,capabilities:{...paid.capabilities,requestRefund:false}}),
 succeeded:OrderDetail.parse({...paid,payment:{...payment,refundedMinor:3000,refundableMinor:7000,netPaidMinor:7000},refunds:[{...approved,status:"SUCCEEDED",providerReference:"re_fixture",lastCheckedAt:now}]}),
 failed:OrderDetail.parse({...paid,refunds:[{...approved,status:"FAILED",providerReference:"re_fixture",lastCheckedAt:now}]}),
 rejected:OrderDetail.parse({...paid,refunds:[{...baseRefund,status:"REJECTED",approver:{id:ids.finance,name:"Sam"}}]}),
 withdrawn:OrderDetail.parse({...paid,refunds:[{...baseRefund,status:"WITHDRAWN"}]}),
 refundExpired:OrderDetail.parse({...paid,refunds:[{...baseRefund,status:"EXPIRED"}]}),
 canceled:OrderDetail.parse({...baseOrder,status:"CANCELED",reservation:{...reserved,status:"RELEASED"},capabilities:{reserve:false,cancel:false,startCheckout:false,requestRefund:false,reconcile:false}}),
 review:OrderDetail.parse({...paid,payment:{...payment,reviewRequired:true},attention:{code:"PROVIDER_MISMATCH",message:"Finance review required.",since:now},capabilities:{...paid.capabilities,requestRefund:false}})
};
export const approval=RefundSummary.parse({...baseRefund,status:"REQUESTED",orderId:ids.order,paymentId:ids.payment,approvalFingerprint:fingerprint,eligibility:{approve:true,reject:true,withdraw:false,reconcile:false}});
export const inventory=Inventory.parse({skuId:ids.sku,sku:"BAG-01",name:"Field bag",unitPriceMinor:10000,currency:"USD",onHand:1,reserved:0,available:1,committedLifetime:0,reviewRequired:false});
export const session=Session.parse({user:{id:ids.operator,displayName:"Alex"},tenants:[{id:ids.tenant,name:"Northstar Supply",roles:["operator"]}],csrfToken:"fixture-only-not-a-real-token-123456789"});
export const receipt=Receipt.parse({resourceId:ids.order,operationId:ids.operation,acceptedAt:now});
export const errors={
 stock:ApiError.parse({error:{code:"STOCK_CONFLICT",message:"Only 0 units available.",requestId:"req_fixture",details:{skuId:ids.sku,requested:1,available:0},retryable:false}}),
 refund:ApiError.parse({error:{code:"REFUND_LIMIT",message:"Refund exceeds available amount.",requestId:"req_fixture",details:{requestedMinor:6000,refundableMinor:4000,currency:"USD"},retryable:false}}),
 forbidden:ApiError.parse({error:{code:"FORBIDDEN",message:"Action not permitted.",requestId:"req_fixture",retryable:false}}),
 notFound:ApiError.parse({error:{code:"NOT_FOUND",message:"Resource not found.",requestId:"req_fixture",retryable:false}})
};
export const event=InboxEvent.parse({schemaVersion:1,provider:"stripe",account:"sandbox-config-1",eventId:"evt_fixture",eventType:"refund.updated",objectId:"re_fixture",providerCreatedAt:now,receivedAt:now,livemode:false,status:"RECEIVED"});
export const job=Job.parse({schemaVersion:1,jobId:ids.job,kind:"REFUND_SUBMIT",tenantId:ids.tenant,targetId:ids.refund,operationId:ids.operation,correlationId:"req_fixture"});
export const refundObservation=ProviderObservation.parse({account:"sandbox-config-1",livemode:false,observedAt:now,expectedRevision:5,kind:"REFUND",refundId:"re_fixture",paymentIntentId:"pi_fixture",operationId:ids.operation,amountMinor:3000,currency:"USD",status:"succeeded"});
