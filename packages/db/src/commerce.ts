import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { CreateOrder, VersionedCommand, RequestRefund, ApproveRefund, RejectRefund, EmptyCommand, canonicalApproval, Mutation } from "../../contracts/src/index.js";
import type { ActorContext, Receipt } from "../../contracts/src/index.js";
import { DomainError } from "../../domain/src/errors.js";
import { tx,member,requireRole,clock,command,audit,operation,enqueue,sha } from "./transaction.js";
import type { DB } from "./transaction.js";

export type OrderRow={id:string;sku_id:string;quantity:number;unit_price_minor:string;total_minor:string;status:string;version:string;number:string;updated_at:Date};
export type PaymentRow={id:string;order_id:string;amount_minor:string;status:string;account:string;captured_minor:string;held_minor:string;refunded_minor:string;review_required:boolean;active_refund_id:string|null;version:string;checkout_session_id:string|null;checkout_status:string|null;payment_intent_id:string|null;checkout_url:string|null;last_checked_at:Date|null;next_check_at:Date|null};
export type RefundRow={id:string;payment_id:string;amount_minor:string;status:string;reason:"PRICING_CORRECTION"|"CUSTOMER_SERVICE"|"OTHER";note:string;requester_id:string;approver_id:string|null;fingerprint:string;policy_version:number;expires_at:Date;account:string;provider_id:string|null;last_checked_at:Date|null;next_check_at:Date|null};
export type ReservationRow={id:string;status:string;quantity:number;expires_at:Date;close_reason:string|null};
export async function lockOrder(db:DB,tenant:string,id:string){const row=(await db.query<OrderRow>("SELECT * FROM orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[tenant,id])).rows[0];if(!row)throw new DomainError("NOT_FOUND");return row;}
export async function lockStock(db:DB,t:string,o:OrderRow){await db.query("SELECT sku_id FROM inventory WHERE tenant_id=$1 AND sku_id=$2 FOR UPDATE",[t,o.sku_id]);}
export async function lockPayment(db:DB,t:string,orderId:string){const p=(await db.query<PaymentRow>("SELECT * FROM payments WHERE tenant_id=$1 AND order_id=$2 FOR UPDATE",[t,orderId])).rows[0];if(!p)throw new DomainError("INVALID_TRANSITION");return p;}
export async function lockRefund(db:DB,t:string,id:string){const r=(await db.query<RefundRow>("SELECT * FROM refunds WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[t,id])).rows[0];if(!r)throw new DomainError("NOT_FOUND");return r;}
export async function reservation(db:DB,t:string,id:string){return (await db.query<ReservationRow>("SELECT id,status,quantity,expires_at,close_reason FROM reservations WHERE tenant_id=$1 AND order_id=$2 FOR UPDATE",[t,id])).rows[0];}
export function fingerprint(t:string,o:OrderRow,p:PaymentRow,r:RefundRow){return "sha256:"+sha(canonicalApproval({tenantId:t,orderId:o.id,paymentId:p.id,refundId:r.id,amountMinor:Number(r.amount_minor),currency:"USD",reason:r.reason,note:r.note,requesterId:r.requester_id,policyVersion:r.policy_version,expiresAt:r.expires_at.toISOString()}));}
const result=(resourceId:string,operationId:string|null=null)=>({resourceId,operationId});
function event(db:DB,a:ActorContext,id:string,type:string,from:string|null,to:string,aggregate:"ORDER"|"REFUND"="ORDER",amount?:number,summary?:string){return audit(db,{tenantId:a.tenantId,id,type,aggregate,actorId:a.actorId,kind:"USER",correlation:a.requestId,from,to,...(amount===undefined?{}:{amount}),...(summary===undefined?{}:{summary})});}
async function touch(db:DB,t:string,p:string,o:string){await db.query("UPDATE payments SET version=version+1 WHERE tenant_id=$1 AND id=$2",[t,p]);await db.query("UPDATE orders SET version=version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,o]);}
export type CheckoutConfig={account:string;origin:string;paymentMethodConfiguration:string};
export class CommerceCommands{
 constructor(readonly pool:Pool,private readonly config:CheckoutConfig){if(!/^pmc_[A-Za-z0-9_]+$/.test(config.paymentMethodConfiguration))throw Error("Card-only configuration required");}
 async createOrder(a:ActorContext,key:string,input:unknown){
  const body=CreateOrder.parse(input);
  return tx(this.pool,async db=>{requireRole(await member(db,a),"operator");
   return command(db,a,"POST /orders",key,body,201,async()=>{
    const sku=(await db.query<{unit_price_minor:string}>("SELECT unit_price_minor FROM catalog_skus WHERE tenant_id=$1 AND id=$2",[a.tenantId,body.skuId])).rows[0];
    if(!sku)throw new DomainError("NOT_FOUND");if(Number(sku.unit_price_minor)*body.quantity>100000000)throw new DomainError("VALIDATION_ERROR");
    const id=randomUUID();await db.query("INSERT INTO orders(tenant_id,id,number,sku_id,quantity,unit_price_minor) VALUES($1,$2,$3,$4,$5,$6)",[a.tenantId,id,"CO-"+id.slice(0,12).replaceAll("-","").toUpperCase(),body.skuId,body.quantity,sku.unit_price_minor]);await event(db,a,id,"ORDER_CREATED",null,"DRAFT");return result(id);
   });
  });
 }
 async startCheckout(a:ActorContext,id:string,key:string,expectedVersion?:number):Promise<{receipt:Receipt;jobId:string}>{
  const body=VersionedCommand.parse(expectedVersion===undefined?{}:{expectedVersion});
  return tx(this.pool,async db=>{requireRole(await member(db,a),"operator");
   const receipt=await command(db,a,"POST /orders/"+id+"/checkout",key,body,202,async()=>{
    const t=a.tenantId,o=await lockOrder(db,t,id);await lockStock(db,t,o);const hold=await reservation(db,t,id),now=await clock(db);
    if(o.status!=="RESERVED"||hold?.status!=="ACTIVE"||hold.expires_at<=now||(expectedVersion!==undefined&&Number(o.version)!==expectedVersion))throw new DomainError("INVALID_TRANSITION");
    const sku=(await db.query<{name:string}>("SELECT name FROM catalog_skus WHERE tenant_id=$1 AND id=$2",[t,o.sku_id])).rows[0]!;
    const p=randomUUID(),op=randomUUID();
    // Stripe minimum expiry 30 minutes: persist provider expiry independent from local hold.
    const mutation=Mutation.parse({kind:"CHECKOUT_CREATE",intent:{operationId:op,tenantId:t,orderId:o.id,skuName:sku.name,quantity:o.quantity,unitPriceMinor:Number(o.unit_price_minor),currency:"USD",expiresAt:new Date(now.getTime()+60*60*1000).toISOString(),paymentMethodConfiguration:this.config.paymentMethodConfiguration,successUrl:new URL("/orders/"+o.id,this.config.origin).href,cancelUrl:new URL("/orders/"+o.id,this.config.origin).href}});
    await db.query("INSERT INTO payments(tenant_id,id,order_id,amount_minor,status,account) VALUES($1,$2,$3,$4,'STARTING',$5)",[t,p,o.id,o.total_minor,this.config.account]);
    await operation(db,t,p,null,mutation);
    await enqueue(db,t,"CHECKOUT_CREATE",p,op,a.requestId,"checkout:"+op);
    await db.query("UPDATE orders SET status='PAYMENT_PENDING',version=version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,id]);
    await event(db,a,id,"CHECKOUT_REQUESTED","RESERVED","PAYMENT_PENDING");return result(id,op);
   });
   const job=(await db.query<{id:string}>("SELECT id FROM jobs WHERE tenant_id=$1 AND operation_id=$2 AND kind='CHECKOUT_CREATE'",[a.tenantId,receipt.operationId])).rows[0];if(!job)throw Error("Checkout job missing");return {receipt,jobId:job.id};
  });
 }
 async cancel(a:ActorContext,id:string,key:string,expectedVersion?:number){
  const body=VersionedCommand.parse(expectedVersion===undefined?{}:{expectedVersion});
  return tx(this.pool,async db=>{requireRole(await member(db,a),"operator");return command(db,a,"POST /orders/"+id+"/cancel",key,body,result=>result.operationId?202:200,async()=>{
   const t=a.tenantId,o=await lockOrder(db,t,id);await lockStock(db,t,o);const h=await reservation(db,t,id);
   if(expectedVersion!==undefined&&Number(o.version)!==expectedVersion)throw new DomainError("INVALID_TRANSITION");
   if(!["DRAFT","RESERVED","PAYMENT_PENDING"].includes(o.status))throw new DomainError("INVALID_TRANSITION");
   const p=o.status==="PAYMENT_PENDING"?await lockPayment(db,t,id):null;
   const op=await closeReservation(db,t,o,h,p,"CANCELED",a.requestId);
   await event(db,a,id,op?"PAYMENT_VERIFYING":"STOCK_RELEASED",o.status,op?"PAYMENT_PENDING":"CANCELED");return result(id,op);
  });});
 }
 async requestReconciliation(a:ActorContext,id:string,key:string){
  return tx(this.pool,async db=>{requireRole(await member(db,a),"finance");return command(db,a,"POST /orders/"+id+"/reconcile",key,{},202,async()=>{
   const t=a.tenantId,o=await lockOrder(db,t,id),p=await lockPayment(db,t,o.id);
   const op=(await db.query<{id:string}>("SELECT id FROM operations WHERE tenant_id=$1 AND payment_id=$2 AND kind='CHECKOUT_CREATE'",[t,p.id])).rows[0];if(!op)throw new DomainError("INVALID_TRANSITION");
   await enqueue(db,t,"PAYMENT_RECONCILE",p.id,op.id,a.requestId,"read:"+op.id,true);
   const pending=(await db.query<{id:string;refund_id:string}>("SELECT op.id,op.refund_id FROM operations op JOIN refunds r ON r.tenant_id=op.tenant_id AND r.id=op.refund_id WHERE op.tenant_id=$1 AND op.payment_id=$2 AND r.status IN ('SUBMITTING','UNKNOWN','PENDING')",[t,p.id])).rows;
   for(const x of pending)await enqueue(db,t,"REFUND_RECONCILE",x.refund_id,x.id,a.requestId,"read:"+x.id,true);
   return result(id,op.id);
  });});
 }
 async requestRefund(a:ActorContext,id:string,key:string,input:unknown){
  const body=RequestRefund.parse(input);
  return tx(this.pool,async db=>{requireRole(await member(db,a),"operator");return command(db,a,"POST /orders/"+id+"/refunds",key,body,201,async()=>{
   return requestRefundInTransaction(db,a,id,body);
  });});
 }
 async decideRefund(a:ActorContext,id:string,key:string,decision:"approve"|"reject"|"withdraw",input:unknown){
  const body=decision==="approve"?ApproveRefund.parse(input):decision==="reject"?RejectRefund.parse(input):EmptyCommand.parse(input); 
  return tx(this.pool,async db=>{requireRole(await member(db,a),decision==="withdraw"?"operator":"finance");return command(db,a,"POST /refunds/"+id+"/"+decision,key,body,decision==="approve"?202:200,async()=>{
   const t=a.tenantId,ref=(await db.query<{order_id:string}>("SELECT p.order_id FROM refunds r JOIN payments p ON p.tenant_id=r.tenant_id AND p.id=r.payment_id WHERE r.tenant_id=$1 AND r.id=$2",[t,id])).rows[0];if(!ref)throw new DomainError("NOT_FOUND");
   const o=await lockOrder(db,t,ref.order_id),p=await lockPayment(db,t,o.id),r=await lockRefund(db,t,id),now=await clock(db);
   if(r.status!=="REQUESTED"||r.expires_at<=now)throw new DomainError("INVALID_TRANSITION");
   if(decision==="withdraw"){if(r.requester_id!==a.actorId)throw new DomainError("FORBIDDEN");}
   else {if(r.requester_id===a.actorId)throw new DomainError("SELF_APPROVAL");if(!("fingerprint" in body)||body.fingerprint!==r.fingerprint||r.fingerprint!==fingerprint(t,o,p,r))throw new DomainError("STALE_APPROVAL");}
   if(decision==="approve"){
    if(p.review_required||p.status!=="SUCCEEDED"||!p.payment_intent_id)throw new DomainError("PAYMENT_UNCERTAIN");
    const op=randomUUID(),m=Mutation.parse({kind:"REFUND_SUBMIT",intent:{operationId:op,paymentIntentId:p.payment_intent_id,amountMinor:Number(r.amount_minor),currency:"USD"}});
    await db.query("UPDATE refunds SET status='APPROVED',approver_id=$3 WHERE tenant_id=$1 AND id=$2",[t,id,a.actorId]);await operation(db,t,p.id,id,m);await enqueue(db,t,"REFUND_SUBMIT",id,op,a.requestId,"refund:"+op);await touch(db,t,p.id,o.id);await event(db,a,id,"REFUND_APPROVED","REQUESTED","APPROVED","REFUND",Number(r.amount_minor));return result(id,op);
   }
   const status=decision==="reject"?"REJECTED":"WITHDRAWN";
   await db.query("UPDATE refunds SET status=$3,approver_id=$4 WHERE tenant_id=$1 AND id=$2",[t,id,status,decision==="reject"?a.actorId:null]);
   await db.query("UPDATE payments SET held_minor=held_minor-$3 WHERE tenant_id=$1 AND id=$2",[t,p.id,r.amount_minor]);await touch(db,t,p.id,o.id);await event(db,a,id,"REFUND_"+status,"REQUESTED",status,"REFUND",Number(r.amount_minor),decision==="reject"&&"comment" in body&&typeof body.comment==="string"?"Finance rejection: "+body.comment:undefined);return result(id);
  });});
 }
}

export async function closeReservation(db:DB,t:string,o:OrderRow,h:ReservationRow|undefined,p:PaymentRow|null,reason:"CANCELED"|"EXPIRED",correlation:string):Promise<string|null>{
 if(!["DRAFT","RESERVED","PAYMENT_PENDING"].includes(o.status))return null;
 let op:{id:string;first_possible_submit_at:Date|null}|undefined;
 if(p)op=(await db.query<{id:string;first_possible_submit_at:Date|null}>("SELECT id,first_possible_submit_at FROM operations WHERE tenant_id=$1 AND payment_id=$2 AND kind='CHECKOUT_CREATE' FOR UPDATE",[t,p.id])).rows[0];
 if(p&&(!op||op.first_possible_submit_at||p.checkout_session_id||p.payment_intent_id)){
  if(!h||!op)throw Error("Missing durable checkout identity");
  await db.query("UPDATE reservations SET status='CLOSING',close_reason=COALESCE(close_reason,$3) WHERE tenant_id=$1 AND id=$2 AND status IN ('ACTIVE','CLOSING')",[t,h.id,reason]);
  await db.query("UPDATE payments SET status='VERIFYING',checkout_url=NULL,version=version+1 WHERE tenant_id=$1 AND id=$2 AND status<>'SUCCEEDED'",[t,p.id]);
  await db.query("UPDATE orders SET version=version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,o.id]);
  if(p.checkout_session_id&&p.checkout_status!=="expired"&&p.checkout_status!=="complete"){
   const prior=(await db.query<{id:string}>("SELECT id FROM operations WHERE tenant_id=$1 AND payment_id=$2 AND kind='CHECKOUT_EXPIRE'",[t,p.id])).rows[0];
   const expire=prior?.id??await operation(db,t,p.id,null,Mutation.parse({kind:"CHECKOUT_EXPIRE",intent:{operationId:randomUUID(),sessionId:p.checkout_session_id}}));
   await enqueue(db,t,"CHECKOUT_EXPIRE",p.id,expire,correlation,"expire:"+expire,true);return expire;
  }
  await enqueue(db,t,"PAYMENT_RECONCILE",p.id,op.id,correlation,"read:"+op.id,true);return op.id;
 }
 if(h&&["ACTIVE","CLOSING"].includes(h.status)){
  await db.query("UPDATE reservations SET status='RELEASED',close_reason=COALESCE(close_reason,$3) WHERE tenant_id=$1 AND id=$2",[t,h.id,reason]);
  await db.query("UPDATE inventory SET reserved=reserved-$3 WHERE tenant_id=$1 AND sku_id=$2",[t,o.sku_id,h.quantity]);
 }
 if(p){await db.query("UPDATE payments SET status='CANCELED_NO_PAY',checkout_url=NULL,version=version+1 WHERE tenant_id=$1 AND id=$2",[t,p.id]);if(op)await db.query("UPDATE operations SET state='CANCELED' WHERE tenant_id=$1 AND id=$2",[t,op.id]);}
 await db.query("UPDATE orders SET status=$3,version=version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,o.id,reason]);return null;
}

export async function requestRefundInTransaction(db:DB,a:ActorContext,id:string,body:ReturnType<typeof RequestRefund.parse>,proposalId?:string){
   const t=a.tenantId,o=await lockOrder(db,t,id),p=await lockPayment(db,t,id);
   if(o.status!=="PAID"||p.status!=="SUCCEEDED"||p.review_required||p.active_refund_id)throw new DomainError("PAYMENT_UNCERTAIN");
   const available=Number(p.captured_minor)-Number(p.held_minor)-Number(p.refunded_minor);
   if(body.amountMinor>available)throw new DomainError("REFUND_LIMIT",{requestedMinor:body.amountMinor,refundableMinor:available,currency:"USD"});
   const r=randomUUID(),now=await clock(db),expires=new Date(now.getTime()+24*60*60*1000);
   const hash="sha256:"+sha(canonicalApproval({tenantId:t,orderId:id,paymentId:p.id,refundId:r,amountMinor:body.amountMinor,currency:"USD",reason:body.reason,note:body.note,requesterId:a.actorId,policyVersion:1,expiresAt:expires.toISOString()}));
   await db.query("INSERT INTO refunds(tenant_id,id,payment_id,amount_minor,reason,note,status,requester_id,fingerprint,expires_at,account) VALUES($1,$2,$3,$4,$5,$6,'REQUESTED',$7,$8,$9,$10)",[t,r,p.id,body.amountMinor,body.reason,body.note,a.actorId,hash,expires,p.account]);
   await db.query("UPDATE payments SET held_minor=held_minor+$3 WHERE tenant_id=$1 AND id=$2",[t,p.id,body.amountMinor]);await touch(db,t,p.id,id);await event(db,a,r,"REFUND_REQUESTED",null,"REQUESTED","REFUND",body.amountMinor,proposalId?"AI-assisted refund request from proposal "+proposalId:undefined);return result(r);
}
