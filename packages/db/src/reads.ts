import type { Pool } from "pg";
import { OrderDetail,Refund,OrderSummary,OrdersPage,InventoryPage,ActivityPage,Operation,Session,RefundDetail,RefundsPage,OrdersQuery,InventoryQuery,RefundsQuery,ActivityQuery } from "../../contracts/src/index.js";
import type { ActorContext,Role } from "../../contracts/src/index.js";
import { tx,member } from "./transaction.js";
import { DomainError } from "../../domain/src/errors.js";
import {binding,cursor,page,timeKey} from "./pagination.js";
import type { DB } from "./transaction.js";
import type { OrderRow,PaymentRow,RefundRow,ReservationRow } from "./commerce.js";
type OrderJoin=OrderRow&{code:string;name:string};
type RefundJoin=RefundRow&{requester_name:string;approver_name:string|null;operation_id:string|null;order_id:string;number:string;total_minor:string};
const iso=(d:Date|null)=>d?.toISOString()??null;
const attention=(code:string,message:string,since:Date)=>({code,message,since:since.toISOString()});
function payment(p:PaymentRow,operator:boolean){
 const captured=Number(p.captured_minor),held=Number(p.held_minor),refunded=Number(p.refunded_minor);
 return {id:p.id,status:p.status,capturedMinor:captured,heldMinor:held,refundedMinor:refunded,refundableMinor:captured-held-refunded,netPaidMinor:captured-refunded,providerReference:p.payment_intent_id??p.checkout_session_id,reviewRequired:p.review_required,checkoutUrl:operator&&p.status==="AWAITING_PAYMENT"?p.checkout_url:null,lastCheckedAt:iso(p.last_checked_at),nextCheckAt:iso(p.next_check_at)};
}
const refundSql="SELECT r.*,(SELECT min(j.next_run_at) FROM jobs j WHERE j.tenant_id=r.tenant_id AND j.operation_id=op.id AND j.state='QUEUED') AS next_check_at,u.display_name AS requester_name,au.display_name AS approver_name,op.id AS operation_id,p.order_id,o.number,o.total_minor FROM refunds r JOIN payments p ON p.tenant_id=r.tenant_id AND p.id=r.payment_id JOIN orders o ON o.tenant_id=p.tenant_id AND o.id=p.order_id JOIN users u ON u.id=r.requester_id LEFT JOIN users au ON au.id=r.approver_id LEFT JOIN operations op ON op.tenant_id=r.tenant_id AND op.refund_id=r.id";
function refund(r:RefundJoin,roles:Role[],a:ActorContext,now:Date){
 const eligible=roles.includes("finance")&&r.status==="REQUESTED"&&r.requester_id!==a.actorId&&r.expires_at>now;
 return Refund.parse({id:r.id,status:r.status,amountMinor:Number(r.amount_minor),currency:"USD",reason:r.reason,note:r.note,requester:{id:r.requester_id,name:r.requester_name},approver:r.approver_id?{id:r.approver_id,name:r.approver_name??"Finance"}:null,approvalFingerprint:eligible?r.fingerprint:null,expiresAt:r.expires_at.toISOString(),operationId:r.operation_id,providerReference:r.provider_id,lastCheckedAt:iso(r.last_checked_at),nextCheckAt:iso(r.next_check_at),attention:r.status==="UNKNOWN"?attention("REFUND_UNKNOWN","Refund outcome not confirmed. Funds remain held.",r.last_checked_at??now):null});
}
async function order(db:DB,a:ActorContext,id:string,roles:Role[]){
 const t=a.tenantId,operator=roles.includes("operator"),finance=roles.includes("finance");
 const o=(await db.query<OrderJoin>("SELECT o.*,s.code,s.name FROM orders o JOIN catalog_skus s ON s.tenant_id=o.tenant_id AND s.id=o.sku_id WHERE o.tenant_id=$1 AND o.id=$2",[t,id])).rows[0];if(!o)throw new DomainError("NOT_FOUND");
 const p=(await db.query<PaymentRow>("SELECT p.*,(SELECT min(j.next_run_at) FROM jobs j JOIN operations op ON op.tenant_id=j.tenant_id AND op.id=j.operation_id WHERE op.tenant_id=p.tenant_id AND op.payment_id=p.id AND op.refund_id IS NULL AND j.state='QUEUED') AS next_check_at FROM payments p WHERE p.tenant_id=$1 AND order_id=$2",[t,id])).rows[0];
 const h=(await db.query<ReservationRow>("SELECT id,status,quantity,expires_at FROM reservations WHERE tenant_id=$1 AND order_id=$2",[t,id])).rows[0];
 const rs=p?(await db.query<RefundJoin>(refundSql+" WHERE r.tenant_id=$1 AND p.id=$2 ORDER BY r.expires_at DESC,r.id",[t,p.id])).rows:[];
 const now=(await db.query<{now:Date}>("SELECT clock_timestamp() AS now")).rows[0]!.now;
 return OrderDetail.parse({id:o.id,number:o.number,version:Number(o.version),status:o.status,sku:{id:o.sku_id,code:o.code,name:o.name},quantity:o.quantity,unitPriceMinor:Number(o.unit_price_minor),totalMinor:Number(o.total_minor),currency:"USD",reservation:h?{id:h.id,status:h.status,quantity:h.quantity,expiresAt:h.expires_at.toISOString()}:null,payment:p?payment(p,operator):null,refunds:rs.map(r=>refund(r,roles,a,now)),capabilities:{reserve:operator&&o.status==="DRAFT",cancel:operator&&["DRAFT","RESERVED","PAYMENT_PENDING"].includes(o.status),startCheckout:operator&&o.status==="RESERVED"&&h?.status==="ACTIVE"&&h.expires_at>now,requestRefund:operator&&o.status==="PAID"&&p?.status==="SUCCEEDED"&&!p.review_required&&!p.active_refund_id&&Number(p.captured_minor)>Number(p.held_minor)+Number(p.refunded_minor),reconcile:finance&&Boolean(p)},attention:p?.review_required?attention("PROVIDER_MISMATCH","Finance review required. Do not retry.",p.last_checked_at??o.updated_at):p?.status==="VERIFYING"?attention("PAYMENT_UNCERTAIN","Payment is not confirmed. Stock remains held.",p.last_checked_at??o.updated_at):rs.some(r=>r.status==="UNKNOWN")?attention("REFUND_UNKNOWN","Refund outcome not confirmed. Funds remain held.",o.updated_at):null,updatedAt:o.updated_at.toISOString()});
}
export class CommerceReads{
 constructor(readonly pool:Pool){}
 async session(userId:string,csrfToken:string){
  return tx(this.pool,async db=>{const u=(await db.query<{id:string;display_name:string}>("SELECT id,display_name FROM users WHERE id=$1 AND active",[userId])).rows[0];if(!u)throw new DomainError("UNAUTHENTICATED");const tenants=(await db.query<{id:string;name:string;roles:Role[]}>("SELECT t.id,t.name,array_agg(m.role ORDER BY m.role) AS roles FROM tenants t JOIN memberships m ON m.tenant_id=t.id WHERE m.user_id=$1 GROUP BY t.id,t.name ORDER BY t.name",[userId])).rows;return Session.parse({user:{id:u.id,displayName:u.display_name},tenants,csrfToken});});
 }
 async order(a:ActorContext,id:string){return tx(this.pool,async db=>{await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");return order(db,a,id,await member(db,a));});}
 async orders(a:ActorContext,input:unknown={}){
  const q=OrdersQuery.parse(input),scope=binding(a.tenantId,"orders",q),after=cursor(q.cursor,scope,"time");
  return tx(this.pool,async db=>{await member(db,a);
   // One set-based summary query; no detail retrieval, approval hashes or actor joins.
   const rows=(await db.query<OrderJoin&{cursor_key:string;stock:string;payment_status:string;rollup:string;attention_code:string|null;attention_since:Date}>(`
    WITH refund_flags AS MATERIALIZED (SELECT r.payment_id,bool_or(r.status='UNKNOWN') AS unknown,bool_or(r.status IN ('APPROVED','SUBMITTING','PENDING','UNKNOWN')) AS in_progress,bool_or(r.status='REQUESTED') AS requested FROM refunds r WHERE r.tenant_id=$1 GROUP BY r.payment_id), summaries AS MATERIALIZED (
     SELECT o.*,s.code,s.name,COALESCE(h.status,'NONE') AS stock,COALESCE(p.status,'NOT_STARTED') AS payment_status,
      CASE WHEN p.review_required OR flags.unknown THEN 'ATTENTION' WHEN flags.in_progress THEN 'IN_PROGRESS' WHEN flags.requested THEN 'REQUESTED'
       WHEN p.refunded_minor>0 THEN CASE WHEN p.refunded_minor=p.captured_minor THEN 'FULL' ELSE 'PARTIAL' END ELSE 'NONE' END AS rollup,
      CASE WHEN p.review_required THEN 'PROVIDER_MISMATCH' WHEN p.status='VERIFYING' THEN 'PAYMENT_UNCERTAIN' WHEN flags.unknown THEN 'REFUND_UNKNOWN' WHEN h.status='ACTIVE' AND h.expires_at<=clock_timestamp() THEN 'RESERVATION_EXPIRED' WHEN flags.requested THEN 'APPROVAL_REQUIRED' ELSE NULL END AS attention_code,
      COALESCE(p.last_checked_at,o.updated_at) AS attention_since
     FROM orders o JOIN catalog_skus s ON s.tenant_id=o.tenant_id AND s.id=o.sku_id
     LEFT JOIN reservations h ON h.tenant_id=o.tenant_id AND h.order_id=o.id
     LEFT JOIN payments p ON p.tenant_id=o.tenant_id AND p.order_id=o.id
     LEFT JOIN refund_flags flags ON flags.payment_id=p.id
     WHERE o.tenant_id=$1 AND ($2::text IS NULL OR strpos(lower(o.number),lower($2))>0 OR strpos(lower(s.code),lower($2))>0 OR strpos(lower(s.name),lower($2))>0)
       AND ($7::timestamptz IS NULL OR (o.updated_at,o.id)<($7::timestamptz,$8::uuid))
    ) SELECT *,${timeKey("updated_at")} AS cursor_key FROM summaries
    WHERE ($3::text IS NULL OR stock=$3) AND ($4::text IS NULL OR payment_status=$4) AND ($5::text IS NULL OR rollup=$5)
      AND ($6::boolean IS NULL OR (attention_code IS NOT NULL)=$6)
    ORDER BY updated_at DESC,id DESC LIMIT $9`,[a.tenantId,q.search??null,q.stock??null,q.payment??null,q.refund??null,q.attention??null,after?.key??null,after?.id??null,q.limit+1])).rows;
   const result=page(rows,q.limit,scope);
   const descriptions:Record<string,string>={PROVIDER_MISMATCH:"Finance review required. Do not retry.",PAYMENT_UNCERTAIN:"Payment is not confirmed. Stock remains held.",REFUND_UNKNOWN:"Refund outcome not confirmed. Funds remain held.",RESERVATION_EXPIRED:"Reservation deadline passed; awaiting closure.",APPROVAL_REQUIRED:"Refund awaiting finance decision."};
   return OrdersPage.parse({...result,items:result.items.map(o=>OrderSummary.parse({id:o.id,number:o.number,sku:{id:o.sku_id,code:o.code,name:o.name},quantity:o.quantity,totalMinor:Number(o.total_minor),currency:"USD",status:o.status,stockStatus:o.stock,paymentStatus:o.payment_status,refundStatus:o.rollup,attention:o.attention_code?attention(o.attention_code,descriptions[o.attention_code]??"Needs attention",o.attention_since):null,updatedAt:o.updated_at.toISOString()}))});
  });
 }
 async inventory(a:ActorContext,input:unknown={}){
  const q=InventoryQuery.parse(input),scope=binding(a.tenantId,"inventory",q),after=cursor(q.cursor,scope,"text");
  return tx(this.pool,async db=>{await member(db,a);const rows=(await db.query<{id:string;cursor_key:string;code:string;name:string;unit_price_minor:string;on_hand:string;reserved:string;committed_lifetime:string;review_required:boolean}>("SELECT s.id,s.code AS cursor_key,s.code,s.name,s.unit_price_minor,i.on_hand,i.reserved,i.committed_lifetime,i.review_required FROM catalog_skus s JOIN inventory i ON i.tenant_id=s.tenant_id AND i.sku_id=s.id WHERE s.tenant_id=$1 AND ($2::text IS NULL OR strpos(lower(s.code),lower($2))>0 OR strpos(lower(s.name),lower($2))>0) AND ($3::text IS NULL OR (s.code,s.id)>($3,$4::uuid)) ORDER BY s.code,s.id LIMIT $5",[a.tenantId,q.search??null,after?.key??null,after?.id??null,q.limit+1])).rows;
   const result=page(rows,q.limit,scope);return InventoryPage.parse({...result,items:result.items.map(r=>({skuId:r.id,sku:r.code,name:r.name,unitPriceMinor:Number(r.unit_price_minor),currency:"USD",onHand:Number(r.on_hand),reserved:Number(r.reserved),available:Number(r.on_hand)-Number(r.reserved),committedLifetime:Number(r.committed_lifetime),reviewRequired:r.review_required}))});});
 }
 async activity(a:ActorContext,id:string,input:unknown={}){
  const q=ActivityQuery.parse(input),scope=binding(a.tenantId,"activity:"+id,q),after=cursor(q.cursor,scope,"time");
  return tx(this.pool,async db=>{await member(db,a);const t=a.tenantId;if(!(await db.query("SELECT id FROM orders WHERE tenant_id=$1 AND id=$2",[t,id])).rowCount)throw new DomainError("NOT_FOUND");
   const rows=(await db.query<{id:string;cursor_key:string;tenant_id:string;aggregate_type:string;aggregate_id:string;type:string;actor_kind:string;actor_id:string;actor_name:string|null;occurred_at:Date;correlation_id:string;summary:string;data:unknown}>(`SELECT a.*,u.display_name AS actor_name,${timeKey("a.occurred_at")} AS cursor_key FROM activity a LEFT JOIN users u ON a.actor_kind='USER' AND u.id::text=a.actor_id WHERE a.tenant_id=$1 AND (a.aggregate_id=$2 OR a.aggregate_id IN (SELECT p.id FROM payments p WHERE p.tenant_id=$1 AND p.order_id=$2) OR a.aggregate_id IN (SELECT r.id FROM refunds r JOIN payments p ON p.tenant_id=r.tenant_id AND p.id=r.payment_id WHERE p.tenant_id=$1 AND p.order_id=$2)) AND ($3::timestamptz IS NULL OR (a.occurred_at,a.id)<($3::timestamptz,$4::uuid)) ORDER BY a.occurred_at DESC,a.id DESC LIMIT $5`,[t,id,after?.key??null,after?.id??null,q.limit+1])).rows;
   const result=page(rows,q.limit,scope);return ActivityPage.parse({...result,items:result.items.map(r=>({id:r.id,tenantId:r.tenant_id,aggregateType:r.aggregate_type,aggregateId:r.aggregate_id,type:r.type,actor:{kind:r.actor_kind,id:r.actor_id},occurredAt:r.occurred_at.toISOString(),correlationId:r.correlation_id,summary:r.summary,data:r.data,actorName:r.actor_kind==="WORKER"?"System worker":r.actor_name??"Workspace user"}))});});
 }
 async refunds(a:ActorContext,input:unknown={}){
  const q=RefundsQuery.parse(input),scope=binding(a.tenantId,"refunds",q),after=cursor(q.cursor,scope,"time");
  return tx(this.pool,async db=>{const roles=await member(db,a),now=new Date();
   const rows=(await db.query<RefundJoin&{cursor_key:string}>(refundSql.replace("SELECT r.*,","SELECT r.*,"+timeKey("r.expires_at")+" AS cursor_key,")+" WHERE r.tenant_id=$1 AND ($2::text IS NULL OR r.status=$2) AND ($3::timestamptz IS NULL OR (r.expires_at,r.id)<($3::timestamptz,$4::uuid)) ORDER BY r.expires_at DESC,r.id DESC LIMIT $5",[a.tenantId,q.status??null,after?.key??null,after?.id??null,q.limit+1])).rows;
   const result=page(rows,q.limit,scope);return RefundsPage.parse({...result,items:result.items.map(r=>{const view=refund(r,roles,a,now);return {...view,orderId:r.order_id,paymentId:r.payment_id,eligibility:{approve:!!view.approvalFingerprint,reject:!!view.approvalFingerprint,withdraw:roles.includes("operator")&&r.status==="REQUESTED"&&r.requester_id===a.actorId,reconcile:roles.includes("finance")}}})});});
 }
 async refund(a:ActorContext,id:string){return tx(this.pool,async db=>{const roles=await member(db,a);const r=(await db.query<RefundJoin>(refundSql+" WHERE r.tenant_id=$1 AND r.id=$2",[a.tenantId,id])).rows[0];if(!r)throw new DomainError("NOT_FOUND");const p=(await db.query<PaymentRow>("SELECT p.*,(SELECT min(j.next_run_at) FROM jobs j JOIN operations op ON op.tenant_id=j.tenant_id AND op.id=j.operation_id WHERE op.tenant_id=p.tenant_id AND op.payment_id=p.id AND op.refund_id IS NULL AND j.state='QUEUED') AS next_check_at FROM payments p WHERE p.tenant_id=$1 AND id=$2",[a.tenantId,r.payment_id])).rows[0]!;const view=refund(r,roles,a,new Date());return RefundDetail.parse({...view,orderId:r.order_id,paymentId:r.payment_id,eligibility:{approve:!!view.approvalFingerprint,reject:!!view.approvalFingerprint,withdraw:roles.includes("operator")&&r.status==="REQUESTED"&&r.requester_id===a.actorId,reconcile:roles.includes("finance")},order:{id:r.order_id,number:r.number,totalMinor:Number(r.total_minor),currency:"USD"},payment:payment(p,false)});});}
 async getOperation(a:ActorContext,id:string){return tx(this.pool,async db=>{await member(db,a);const r=(await db.query<{id:string;kind:string;state:string;first_possible_submit_at:Date|null;last_checked_at:Date|null;next_check_at:Date|null;refund_id:string|null;order_id:string}>("SELECT op.*,(SELECT min(j.next_run_at) FROM jobs j WHERE j.tenant_id=op.tenant_id AND j.operation_id=op.id AND j.state='QUEUED') AS next_check_at,p.order_id FROM operations op JOIN payments p ON p.tenant_id=op.tenant_id AND p.id=op.payment_id WHERE op.tenant_id=$1 AND op.id=$2",[a.tenantId,id])).rows[0];if(!r)return null;return Operation.parse({id:r.id,kind:r.kind,state:r.state,firstPossibleSubmitAt:iso(r.first_possible_submit_at),lastCheckedAt:iso(r.last_checked_at),nextCheckAt:iso(r.next_check_at),attention:r.state==="UNKNOWN"?attention("PROVIDER_UNKNOWN","Provider outcome not confirmed.",r.last_checked_at??new Date()):null,resourceId:r.refund_id??r.order_id});});}
}
