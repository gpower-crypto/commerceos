import { OrderDetail, OrderSummary, OrdersPage, RefundSummary, RefundDetail, RefundsPage, InventoryPage, ActivityPage, Operation, Session, ApiError } from "../../packages/contracts/src/index.js";
import { ids, orders, approval, inventory, session, now, fingerprint, errors } from "./commerce.js";
import type { Role, OrderDetail as Detail } from "../../packages/contracts/src/index.js";

// Synthetic UI responses; NEVER a server authorization implementation.
export const foreignIds={sku:"30000000-0000-4000-8000-000000000002",order:"40000000-0000-4000-8000-000000000003",activity:"c0000000-0000-4000-8000-000000000003"};
const roles=(role:Role)=>[role];
const makeSession=(id:string,name:string,tenantId:string,tenantName:string,role:Role)=>Session.parse({user:{id,displayName:name},tenants:[{id:tenantId,name:tenantName,roles:roles(role)}],csrfToken:"fixture-only-not-a-real-token-123456789"});
export const sessions={
 operator:session,
 finance:makeSession(ids.finance,"Sam",ids.tenant,"Northstar Supply","finance"),
 viewer:makeSession(ids.viewer,"Taylor",ids.tenant,"Northstar Supply","viewer"),
 foreign:makeSession(ids.foreignUser,"Jordan",ids.foreignTenant,"Cedar","operator"),
 dualRole:Session.parse({...session,tenants:[{...session.tenants[0],roles:["operator","finance"]}]}),
 switchable:Session.parse({...session,tenants:[...session.tenants,{id:ids.foreignTenant,name:"Cedar",roles:["viewer"]}]})
};
export const foreignSeed={tenantId:ids.foreignTenant,catalog:{id:foreignIds.sku,code:"CED-01",name:"Cedar field kit",unitPriceMinor:4500,currency:"USD",onHand:5},draftOrder:{id:foreignIds.order,quantity:1}} as const;
const noActions={reserve:false,cancel:false,startCheckout:false,requestRefund:false,reconcile:false};
function roleOrder(order:Detail,role:Role):Detail{
 return OrderDetail.parse({...order,capabilities:role==="operator"?order.capabilities:{...noActions,reconcile:role==="finance"&&order.payment!==null},payment:order.payment?{...order.payment,checkoutUrl:role==="operator"?order.payment.checkoutUrl:null}:null,refunds:order.refunds.map(r=>({...r,approvalFingerprint:role==="finance"&&r.status==="REQUESTED"&&r.requester.id!==ids.finance?fingerprint:null}))});
}
export const orderByRole={
 operator:Object.fromEntries(Object.entries(orders).map(([k,v])=>[k,roleOrder(v,"operator")])),
 finance:Object.fromEntries(Object.entries(orders).map(([k,v])=>[k,roleOrder(v,"finance")])),
 viewer:Object.fromEntries(Object.entries(orders).map(([k,v])=>[k,roleOrder(v,"viewer")]))
};
export const foreignOrder=OrderDetail.parse({...orders.draft,id:foreignIds.order,number:"CED-101",sku:{id:foreignIds.sku,code:"CED-01",name:"Cedar field kit"},unitPriceMinor:4500,totalMinor:4500});
const financeApproval=RefundSummary.parse(approval);
const operatorApproval=RefundSummary.parse({...approval,approvalFingerprint:null,eligibility:{approve:false,reject:false,withdraw:true,reconcile:false}});
const viewerApproval=RefundSummary.parse({...approval,approvalFingerprint:null,eligibility:{approve:false,reject:false,withdraw:false,reconcile:false}});
const selfApproval=RefundSummary.parse({...operatorApproval,eligibility:{...operatorApproval.eligibility,reconcile:true}});
export const approvalsByRole={finance:financeApproval,operator:operatorApproval,viewer:viewerApproval,selfApprover:selfApproval};
const detail=(summary:typeof approval)=>RefundDetail.parse({...summary,order:{id:ids.order,number:"CO-1041",totalMinor:10000,currency:"USD"},payment:orders.requested.payment});
export const refundDetails={finance:detail(financeApproval),operator:detail(operatorApproval),viewer:detail(viewerApproval),selfApprover:detail(selfApproval)};
function summary(o:Detail){
 const refundStatus=(o.payment?.reviewRequired||o.refunds.some(r=>r.attention!==null))?"ATTENTION":o.refunds.some(r=>["APPROVED","SUBMITTING","PENDING","UNKNOWN"].includes(r.status))?"IN_PROGRESS":o.refunds.some(r=>r.status==="REQUESTED")?"REQUESTED":o.payment?.refundedMinor?o.payment.refundedMinor===o.payment.capturedMinor?"FULL":"PARTIAL":"NONE";
 return OrderSummary.parse({id:o.id,number:o.number,sku:o.sku,quantity:o.quantity,totalMinor:o.totalMinor,currency:o.currency,status:o.status,stockStatus:o.reservation?.status??"NONE",paymentStatus:o.payment?.status??"NOT_STARTED",refundStatus,attention:o.attention,updatedAt:o.updatedAt});
}
export const pages={
 orders:OrdersPage.parse({items:[summary(orders.requested),summary({...orders.draft,id:ids.competingOrder,number:"CO-1042"})],nextCursor:null}),
 foreignOrders:OrdersPage.parse({items:[summary(foreignOrder)],nextCursor:null}),
 emptyOrders:OrdersPage.parse({items:[],nextCursor:null}),
 inventory:InventoryPage.parse({items:[inventory],nextCursor:null}),
 foreignInventory:InventoryPage.parse({items:[{...inventory,skuId:foreignIds.sku,sku:"CED-01",name:"Cedar field kit",unitPriceMinor:4500,onHand:5,available:5}],nextCursor:null}),
 financeRefunds:RefundsPage.parse({items:[financeApproval],nextCursor:null}),
 viewerRefunds:RefundsPage.parse({items:[viewerApproval],nextCursor:null}),
 emptyRefunds:RefundsPage.parse({items:[],nextCursor:null}),
 activity:ActivityPage.parse({items:[{id:"c0000000-0000-4000-8000-000000000001",tenantId:ids.tenant,aggregateType:"REFUND",aggregateId:ids.refund,type:"REFUND_REQUESTED",actor:{kind:"USER",id:ids.operator},occurredAt:now,correlationId:"req_fixture",summary:"Refund requested",data:{from:null,to:"REQUESTED",amountMinor:3000,currency:"USD"}}],nextCursor:null}),
 foreignActivity:ActivityPage.parse({items:[{id:foreignIds.activity,tenantId:ids.foreignTenant,aggregateType:"ORDER",aggregateId:foreignIds.order,type:"ORDER_CREATED",actor:{kind:"USER",id:ids.foreignUser},occurredAt:now,correlationId:"req_foreign",summary:"Order created",data:{from:null,to:"DRAFT"}}],nextCursor:null})
};
export const operations={
 unknown:Operation.parse({id:ids.operation,kind:"REFUND_SUBMIT",state:"UNKNOWN",firstPossibleSubmitAt:now,lastCheckedAt:now,nextCheckAt:"2026-12-19T10:01:00Z",attention:orders.unknown.attention,resourceId:ids.refund}),
 confirmed:Operation.parse({id:ids.operation,kind:"REFUND_SUBMIT",state:"SUCCEEDED",firstPossibleSubmitAt:now,lastCheckedAt:now,nextCheckAt:null,attention:null,resourceId:ids.refund})
};
export const accessErrors={
 foreign:errors.notFound,forbidden:errors.forbidden,
 unauthorized:ApiError.parse({error:{code:"UNAUTHENTICATED",message:"Sign in to continue.",requestId:"req_fixture",retryable:false}}),
 unavailable:ApiError.parse({error:{code:"TEMPORARILY_UNAVAILABLE",message:"Please retry.",requestId:"req_fixture",retryable:true}})
};
