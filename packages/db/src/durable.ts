import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { JobClaim,VerifiedEventHint,OperationContext,Mutation,DispatchGrant,ProviderObservation,canonicalMutation,dispatchWindow } from "../../contracts/src/index.js";
import type { DurableJobPort,WebhookInboxPort,ClaimWork,LookupResult,ApplyResult,JobFinish,ProviderFailure,RefundObservation } from "../../contracts/src/index.js";
import { tx,clock,enqueue,sha,audit } from "./transaction.js";
import type { DB } from "./transaction.js";
import { lockOrder,lockStock,lockPayment,lockRefund,reservation,fingerprint,closeReservation } from "./commerce.js";
import type { PaymentRow,RefundRow } from "./commerce.js";

type JobRow={id:string;tenant_id:string|null;kind:string;target_id:string;operation_id:string|null;correlation_id:string;lease_token:string;lease_until:Date;attempt:number};
type OpRow={id:string;tenant_id:string;payment_id:string;refund_id:string|null;kind:string;state:string;mutation:unknown;params_hash:string|null;provider_key:string|null;first_possible_submit_at:Date|null;order_id:string};
const readOp="SELECT op.*,p.order_id FROM operations op JOIN payments p ON p.tenant_id=op.tenant_id AND p.id=op.payment_id";
const iso=(d:Date|null)=>d?.toISOString()??null;
function claimRow(j:JobRow){return JobClaim.parse({job:{schemaVersion:1,jobId:j.id,kind:j.kind,tenantId:j.tenant_id,targetId:j.target_id,operationId:j.operation_id,correlationId:j.correlation_id},leaseToken:j.lease_token,leaseUntil:j.lease_until.toISOString(),attempt:j.attempt});}
async function validLease(db:DB,c:JobClaim,lock=false){
 const q=await db.query("SELECT id FROM jobs WHERE id=$1 AND state='LEASED' AND lease_token=$2 AND lease_until>clock_timestamp() AND kind=$3 AND tenant_id IS NOT DISTINCT FROM $4::uuid AND operation_id IS NOT DISTINCT FROM $5::uuid AND target_id=$6"+(lock?" FOR UPDATE":""),[c.job.jobId,c.leaseToken,c.job.kind,c.job.tenantId,c.job.operationId,c.job.targetId]);
 return Boolean(q.rowCount);
}
async function readContext(db:DB,t:string,id:string):Promise<OperationContext|null>{
 const q=await db.query<OpRow>(readOp+" WHERE op.tenant_id=$1 AND op.id=$2",[t,id]);const op=q.rows[0];if(!op)return null;
 const p=(await db.query<PaymentRow>("SELECT * FROM payments WHERE tenant_id=$1 AND id=$2",[t,op.payment_id])).rows[0]!;
 const checkout=(await db.query<{id:string}>("SELECT id FROM operations WHERE tenant_id=$1 AND payment_id=$2 AND kind='CHECKOUT_CREATE'",[t,p.id])).rows[0];
 const hold=(await db.query<{expires_at:Date}>("SELECT expires_at FROM reservations WHERE tenant_id=$1 AND order_id=$2",[t,p.order_id])).rows[0];
 if(!checkout||!hold)return null;
 const refund=op.refund_id?(await db.query<RefundRow>("SELECT * FROM refunds WHERE tenant_id=$1 AND id=$2",[t,op.refund_id])).rows[0]:null;
 return OperationContext.parse({tenantId:t,orderId:p.order_id,paymentId:p.id,refundId:op.refund_id,operationId:op.id,kind:op.kind,state:op.state,checkoutCreateOperationId:checkout.id,revision:Number(p.version),account:p.account,reservationExpiresAt:hold.expires_at.toISOString(),checkoutSessionId:p.checkout_session_id,paymentIntentId:p.payment_intent_id,refundIdAtProvider:refund?.provider_id??null,firstPossibleSubmitAt:iso(op.first_possible_submit_at),mutation:op.mutation,paramsHash:op.params_hash,key:op.provider_key});
}
async function lockContext(db:DB,t:string,id:string){
 const initial=(await db.query<OpRow>(readOp+" WHERE op.tenant_id=$1 AND op.id=$2",[t,id])).rows[0];if(!initial)return null;
 const o=await lockOrder(db,t,initial.order_id);await lockStock(db,t,o);const hold=await reservation(db,t,o.id);const p=await lockPayment(db,t,o.id);
 const r=initial.refund_id?await lockRefund(db,t,initial.refund_id):null;
 const op=(await db.query<OpRow>("SELECT * FROM operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[t,id])).rows[0]!;
 return {o,p,r,op,hold};
}
type Locked=NonNullable<Awaited<ReturnType<typeof lockContext>>>;
async function touch(db:DB,t:string,x:Locked){
 await db.query("UPDATE payments SET version=version+1,last_checked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,x.p.id]);
 await db.query("UPDATE orders SET version=version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,x.o.id]);
}
async function state(db:DB,t:string,id:string,s:string){await db.query("UPDATE operations SET state=$3,last_checked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,id,s]);}
async function log(db:DB,t:string,c:JobClaim,id:string,type:string,from:string|null,to:string,aggregate:"ORDER"|"PAYMENT"|"REFUND"="ORDER",amount?:number){
 await audit(db,{tenantId:t,id,type,aggregate,actorId:"worker",kind:"WORKER",correlation:c.job.correlationId,from,to,...(amount===undefined?{}:{amount})});
}
async function freeze(db:DB,t:string,x:Locked,c:JobClaim){
 await db.query("UPDATE payments SET review_required=true WHERE tenant_id=$1 AND id=$2",[t,x.p.id]);
 await state(db,t,x.op.id,"REVIEW_REQUIRED");await touch(db,t,x);
 if(!x.p.review_required)await log(db,t,c,x.o.id,"REVIEW_REQUIRED",null,"REVIEW_REQUIRED");
 return "REVIEW_REQUIRED" as const;
}
async function queueRead(db:DB,t:string,x:Locked,c:JobClaim){
 await enqueue(db,t,x.r?"REFUND_RECONCILE":"PAYMENT_RECONCILE",x.r?.id??x.p.id,x.op.id,c.job.correlationId,"read:"+x.op.id,true);
}
async function markUnconfirmed(db:DB,t:string,x:Locked,c:JobClaim){
 if(x.r&&x.r.status==="SUBMITTING"){
  await db.query("UPDATE refunds SET status='UNKNOWN',last_checked_at=clock_timestamp(),next_check_at=clock_timestamp()+interval '5 seconds' WHERE tenant_id=$1 AND id=$2",[t,x.r.id]);
  await state(db,t,x.op.id,"UNKNOWN");await touch(db,t,x);
  await log(db,t,c,x.r.id,"REFUND_UNKNOWN","SUBMITTING","UNKNOWN","REFUND",Number(x.r.amount_minor));await queueRead(db,t,x,c);
 }
}
export class PgDurable implements WebhookInboxPort,DurableJobPort{
 constructor(readonly pool:Pool){}
 async ingestVerifiedEvent(input:VerifiedEventHint){
  const hint=VerifiedEventHint.parse(input);
  return tx(this.pool,async db=>{
   const id=randomUUID();const inserted=await db.query<{id:string}>("INSERT INTO webhook_inbox(id,account,event_id,hint) VALUES($1,$2,$3,$4) ON CONFLICT(account,event_id) DO NOTHING RETURNING id",[id,hint.event.account,hint.event.eventId,JSON.stringify(hint)]);
   const row=inserted.rows[0]??(await db.query<{id:string}>("SELECT id FROM webhook_inbox WHERE account=$1 AND event_id=$2",[hint.event.account,hint.event.eventId])).rows[0]!;
   const jobId=await enqueue(db,null,"INBOX_PROCESS",row.id,null,hint.event.eventId,"inbox:"+row.id);
   return {kind:inserted.rowCount?"STORED":"DUPLICATE",inboxId:row.id,jobId} as const;
  });
 }
 async claim(jobId?:string){
  return tx(this.pool,async db=>{
   const row=(await db.query<JobRow>("WITH candidate AS (SELECT id FROM jobs WHERE ($1::uuid IS NULL OR id=$1) AND ((state='QUEUED' AND next_run_at<=clock_timestamp()) OR (state='LEASED' AND lease_until<=clock_timestamp())) ORDER BY next_run_at,id FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE jobs j SET state='LEASED',lease_token=$2,lease_until=clock_timestamp()+interval '2 minutes',attempt=attempt+1 FROM candidate WHERE j.id=candidate.id RETURNING j.*",[jobId??null,randomUUID()])).rows[0];return row?claimRow(row):null;
  });
 }
 async loadClaim(c:JobClaim):Promise<ClaimWork>{return tx(this.pool,async db=>{
  if(!await validLease(db,c))return {kind:"STALE_LEASE"};
  if(c.job.kind==="INBOX_PROCESS"){const row=(await db.query<{hint:unknown}>("SELECT hint FROM webhook_inbox WHERE id=$1",[c.job.targetId])).rows[0];return row?{kind:"INBOX",hint:VerifiedEventHint.parse(row.hint)}:{kind:"MISSING"};}
  if(c.job.kind==="HOLD_SWEEP"||c.job.kind==="APPROVAL_SWEEP")return {kind:"SWEEP",sweep:c.job.kind};
  if(!c.job.tenantId||!c.job.operationId)return {kind:"MISSING"};
  const context=await readContext(db,c.job.tenantId,c.job.operationId);return context?{kind:"OPERATION",context}:{kind:"MISSING"};
 });}
 async findMappedOperation(c:JobClaim,reference:{account:string;kind:"CHECKOUT"|"PAYMENT"|"REFUND";objectId:string}):Promise<LookupResult>{return tx(this.pool,async db=>{
  if(!await validLease(db,c))return {kind:"STALE_LEASE"};
  const sql=reference.kind==="REFUND"?"SELECT op.tenant_id,op.id FROM refunds r JOIN operations op ON op.tenant_id=r.tenant_id AND op.refund_id=r.id WHERE r.account=$1 AND r.provider_id=$2":"SELECT op.tenant_id,op.id FROM payments p JOIN operations op ON op.tenant_id=p.tenant_id AND op.payment_id=p.id AND op.kind='CHECKOUT_CREATE' WHERE p.account=$1 AND "+(reference.kind==="CHECKOUT"?"p.checkout_session_id":"p.payment_intent_id")+"=$2";
  const row=(await db.query<{tenant_id:string;id:string}>(sql,[reference.account,reference.objectId])).rows[0];
  const context=row?await readContext(db,row.tenant_id,row.id):null;return context?{kind:"FOUND",context}:{kind:"UNMAPPED"};
 });}
 async lookupOperation(c:JobClaim,input:ProviderObservation):Promise<LookupResult>{
  const v=ProviderObservation.parse(input),objectId=v.kind==="CHECKOUT"?v.sessionId:v.kind==="PAYMENT"?v.paymentIntentId:v.refundId;
  const mapped=await this.findMappedOperation(c,{account:v.account,kind:v.kind,objectId});if(mapped.kind!=="UNMAPPED")return mapped;
  return tx(this.pool,async db=>{
   if(!await validLease(db,c))return {kind:"STALE_LEASE"};if(!v.operationId)return {kind:"UNMAPPED"};
   const rows=await db.query<{tenant_id:string;id:string}>(readOp+" WHERE op.id=$1 AND p.account=$2",[v.operationId,v.account]);if(rows.rowCount!==1)return {kind:"UNMAPPED"};
   const row=rows.rows[0]!,ctx=await readContext(db,row.tenant_id,row.id);if(!ctx||!ctx.mutation||!ctx.firstPossibleSubmitAt)return {kind:"UNMAPPED"};
   const m=ctx.mutation;
   const match=v.kind==="REFUND"?m.kind==="REFUND_SUBMIT"&&m.intent.amountMinor===v.amountMinor&&m.intent.paymentIntentId===v.paymentIntentId&&(!ctx.refundIdAtProvider||ctx.refundIdAtProvider===v.refundId):m.kind==="CHECKOUT_CREATE"&&m.intent.unitPriceMinor*m.intent.quantity===v.amountMinor&&(v.kind==="CHECKOUT"?(!ctx.checkoutSessionId||ctx.checkoutSessionId===v.sessionId)&&(!ctx.paymentIntentId||ctx.paymentIntentId===v.paymentIntentId):!ctx.paymentIntentId||ctx.paymentIntentId===v.paymentIntentId);
   if(match)return {kind:"FOUND",context:ctx};
   // Canonical metadata points to one known, possibly submitted operation, but terms differ.
   // Preserve balances and freeze that known aggregate before quarantining the inbox hint.
   if(c.job.kind==="INBOX_PROCESS"){
    const x=await lockContext(db,row.tenant_id,row.id);
    if(x&&x.p.account===v.account&&x.op.first_possible_submit_at&&await validLease(db,c,true))await freeze(db,row.tenant_id,x,c);
   }
   return {kind:"MISMATCH"};
  });
 }
 async authorizeDispatch(c:JobClaim,id:string,hash:string,timeoutMs:number):Promise<DispatchGrant|null>{
  if(!c.job.tenantId||c.job.operationId!==id||!["CHECKOUT_CREATE","CHECKOUT_EXPIRE","REFUND_SUBMIT"].includes(c.job.kind))return null;
  const t=c.job.tenantId;
  return tx(this.pool,async db=>{
   // Lock approver membership before domain rows, matching user command lock order.
   const pre=(await db.query<{approver_id:string|null}>("SELECT r.approver_id FROM operations op JOIN refunds r ON r.tenant_id=op.tenant_id AND r.id=op.refund_id WHERE op.tenant_id=$1 AND op.id=$2",[t,id])).rows[0];
   const approved=pre?.approver_id?Boolean((await db.query("SELECT role FROM lock_active_membership($1,$2) WHERE role='finance'",[t,pre.approver_id])).rowCount):false;
   const x=await lockContext(db,t,id);if(!x||!await validLease(db,c,true))return null;
   const {o,p,r,op,hold}=x,now=await clock(db),first=op.first_possible_submit_at??now;
   if(!op.mutation||!op.provider_key||op.params_hash!==hash||["SUCCEEDED","FAILED","CANCELED","REVIEW_REQUIRED"].includes(op.state)||p.review_required)return null;
   const m=Mutation.parse(op.mutation);if(m.kind!==c.job.kind||sha(canonicalMutation(m))!==hash||m.intent.operationId!==id)return null;
   // Require fresh DB time and current stored lease, not caller-provided lease expiry.
   const j=(await db.query<{lease_until:Date}>("SELECT lease_until FROM jobs WHERE id=$1",[c.job.jobId])).rows[0]!;
   const deadline=dispatchWindow({nowMs:now.getTime(),leaseUntilMs:j.lease_until.getTime(),firstPossibleSubmitMs:first.getTime(),timeoutMs});if(deadline===null){if(op.first_possible_submit_at&&now.getTime()-first.getTime()>=20*60*60*1000-30000-timeoutMs)await markUnconfirmed(db,t,x,c);return null;}
   if(m.kind==="CHECKOUT_CREATE"){
    if(o.status!=="PAYMENT_PENDING"||!hold||hold.status!=="ACTIVE"||p.checkout_session_id||hold.expires_at<=now)return null;
    if(Date.parse(m.intent.expiresAt)<now.getTime()+30*60*1000)return null;
   }else if(m.kind==="CHECKOUT_EXPIRE"){
    if(!hold||hold.status!=="CLOSING"||p.checkout_session_id!==m.intent.sessionId||p.status==="SUCCEEDED"||p.checkout_status==="expired"||p.checkout_status==="complete")return null;
   }else{
    if(!r||!["APPROVED","SUBMITTING","UNKNOWN"].includes(r.status)||o.status!=="PAID"||p.status!=="SUCCEEDED"||p.payment_intent_id!==m.intent.paymentIntentId||Number(r.amount_minor)!==m.intent.amountMinor||r.fingerprint!==fingerprint(t,o,p,r)||p.active_refund_id&&p.active_refund_id!==r.id||Number(p.held_minor)<Number(r.amount_minor))return null;
    if(!approved||pre?.approver_id!==r.approver_id){
     if(!op.first_possible_submit_at&&r.status==="APPROVED"){await db.query("UPDATE refunds SET status='CANCELED' WHERE tenant_id=$1 AND id=$2",[t,r.id]);await db.query("UPDATE payments SET held_minor=held_minor-$3 WHERE tenant_id=$1 AND id=$2",[t,p.id,r.amount_minor]);await state(db,t,id,"CANCELED");await touch(db,t,x);await log(db,t,c,r.id,"REFUND_CANCELED","APPROVED","CANCELED","REFUND");}else if(op.first_possible_submit_at)await markUnconfirmed(db,t,x,c);return null;
    }
    await db.query("UPDATE payments SET active_refund_id=$3 WHERE tenant_id=$1 AND id=$2",[t,p.id,r.id]);
    await db.query("UPDATE refunds SET status='SUBMITTING' WHERE tenant_id=$1 AND id=$2",[t,r.id]);
    if(r.status!=="SUBMITTING")await log(db,t,c,r.id,"REFUND_SUBMITTING",r.status,"SUBMITTING","REFUND");
   }
   await db.query("UPDATE operations SET state='SUBMITTING',first_possible_submit_at=COALESCE(first_possible_submit_at,$3) WHERE tenant_id=$1 AND id=$2",[t,id,first]);
   await touch(db,t,x);
   return DispatchGrant.parse({mutation:m,permit:{jobId:c.job.jobId,leaseToken:c.leaseToken,operationId:id,kind:m.kind,key:op.provider_key,paramsHash:hash,expectedRevision:Number(p.version)+1,issuedAt:now.toISOString(),firstPossibleSubmitAt:first.toISOString(),leaseUntil:j.lease_until.toISOString(),dispatchNotAfter:new Date(deadline).toISOString(),timeoutMs}});
  });
 }
 async applyObservation(c:JobClaim,ctx:OperationContext,input:ProviderObservation):Promise<ApplyResult>{
  const v=ProviderObservation.parse(input),t=ctx.tenantId;
  if(v.expectedRevision===null||v.expectedRevision!==ctx.revision)return "RECONCILE";
  if(c.job.tenantId!==null&&(c.job.tenantId!==t||c.job.operationId!==ctx.operationId))return "REVIEW_REQUIRED";
  return tx(this.pool,async db=>{
   const x=await lockContext(db,t,ctx.operationId);if(!x||!await validLease(db,c,true))return "STALE_LEASE";
   const {p,o,r,op,hold}=x;if(Number(p.version)!==v.expectedRevision)return "RECONCILE";
   if(v.account!==p.account||ctx.paymentId!==p.id||!op.first_possible_submit_at&&op.kind!=="PAYMENT_RECONCILE")return freeze(db,t,x,c);
   if(v.kind==="REFUND"){
    if(!r||v.paymentIntentId!==p.payment_intent_id||v.amountMinor!==Number(r.amount_minor)||v.operationId!==null&&v.operationId!==op.id||r.provider_id&&r.provider_id!==v.refundId||!r.provider_id&&v.operationId!==op.id)return freeze(db,t,x,c);
    const terminal=["SUCCEEDED","FAILED","CANCELED","REJECTED","WITHDRAWN","EXPIRED"].includes(r.status),next=v.status==="succeeded"?"SUCCEEDED":v.status==="failed"?"FAILED":v.status==="canceled"?"CANCELED":"PENDING";
    if(terminal){if(next===r.status)return "APPLIED";return freeze(db,t,x,c);}
    if(!["SUBMITTING","PENDING","UNKNOWN"].includes(r.status)||p.active_refund_id!==r.id)return freeze(db,t,x,c);
    if(r.status==="PENDING"&&next==="PENDING"&&r.provider_id===v.refundId){await db.query("UPDATE refunds SET last_checked_at=clock_timestamp(),next_check_at=clock_timestamp()+interval '5 seconds' WHERE tenant_id=$1 AND id=$2",[t,r.id]);return "APPLIED";}
    await db.query("UPDATE refunds SET status=$3,provider_id=$4,last_checked_at=clock_timestamp(),next_check_at=CASE WHEN $3='PENDING' THEN clock_timestamp()+interval '5 seconds' ELSE NULL END WHERE tenant_id=$1 AND id=$2",[t,r.id,next,v.refundId]);
    if(next!=="PENDING"){
     await db.query("UPDATE payments SET held_minor=held_minor-$3,refunded_minor=refunded_minor+$4,active_refund_id=NULL WHERE tenant_id=$1 AND id=$2",[t,p.id,r.amount_minor,next==="SUCCEEDED"?r.amount_minor:0]);
    }
    await state(db,t,op.id,next);await touch(db,t,x);if(r.status!==next)await log(db,t,c,r.id,"REFUND_"+next,r.status,next,"REFUND",Number(r.amount_minor));
    if(next==="PENDING")await queueRead(db,t,x,c);return "APPLIED";
   }
   const original=(await db.query<{id:string}>("SELECT id FROM operations WHERE tenant_id=$1 AND payment_id=$2 AND kind='CHECKOUT_CREATE'",[t,p.id])).rows[0]!;
   if(v.amountMinor!==Number(p.amount_minor)||v.operationId!==null&&v.operationId!==original.id)return freeze(db,t,x,c);
   if(v.kind==="CHECKOUT"){
    if(p.checkout_session_id&&p.checkout_session_id!==v.sessionId||!p.checkout_session_id&&v.operationId!==original.id||p.payment_intent_id&&v.paymentIntentId&&p.payment_intent_id!==v.paymentIntentId)return freeze(db,t,x,c);
    if(p.status==="SUCCEEDED"&&v.status==="expired")return freeze(db,t,x,c);
    if(p.status==="SUCCEEDED"&&v.status!=="complete")return "APPLIED";
    if(p.status==="CANCELED_NO_PAY"&&v.status!=="expired")return freeze(db,t,x,c);
    if(p.status==="CANCELED_NO_PAY"&&v.status==="expired"&&p.checkout_session_id===v.sessionId)return "APPLIED";
    if(p.checkout_session_id===v.sessionId&&p.checkout_status===v.status&&p.payment_intent_id===(v.paymentIntentId??p.payment_intent_id)&&v.status==="open"&&hold?.status==="ACTIVE"&&p.status==="AWAITING_PAYMENT"&&op.state==="SUCCEEDED"){await db.query("UPDATE payments SET last_checked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,p.id]);return "APPLIED";}
    await db.query("UPDATE payments SET checkout_session_id=$3,payment_intent_id=COALESCE(payment_intent_id,$4),checkout_status=$6,checkout_url=CASE WHEN $7='CLOSING' THEN NULL ELSE $5 END,status=CASE WHEN status IN ('SUCCEEDED','CANCELED_NO_PAY') THEN status WHEN $6='open' AND $7<>'CLOSING' THEN 'AWAITING_PAYMENT' ELSE 'VERIFYING' END WHERE tenant_id=$1 AND id=$2",[t,p.id,v.sessionId,v.paymentIntentId,v.status==="open"?v.url:null,v.status,hold?.status??"ACTIVE"]);
    await state(db,t,op.id,"SUCCEEDED");
    // No-pay requires expired checkout AND no PI, or a separate canonical canceled PI read.
    if(v.status==="expired"&&!v.paymentIntentId&&!p.payment_intent_id&&hold&&["ACTIVE","CLOSING"].includes(hold.status)){
     await db.query("UPDATE reservations SET status='RELEASED' WHERE tenant_id=$1 AND id=$2",[t,hold.id]);await db.query("UPDATE inventory SET reserved=reserved-$3 WHERE tenant_id=$1 AND sku_id=$2",[t,o.sku_id,hold.quantity]);await db.query("UPDATE payments SET status='CANCELED_NO_PAY' WHERE tenant_id=$1 AND id=$2",[t,p.id]);const reason=hold.close_reason??"EXPIRED";await db.query("UPDATE orders SET status=$3 WHERE tenant_id=$1 AND id=$2",[t,o.id,reason]);await log(db,t,c,o.id,"PAYMENT_NO_PAY",o.status,reason);
    }else if(v.status==="open"&&hold?.status==="CLOSING"){await closeReservation(db,t,o,hold,{...p,checkout_session_id:v.sessionId,checkout_status:v.status,payment_intent_id:v.paymentIntentId??p.payment_intent_id},"EXPIRED",c.job.correlationId);}else if(p.status!=="SUCCEEDED"&&p.status!=="CANCELED_NO_PAY"){await queueRead(db,t,x,c);}
    await touch(db,t,x);if(v.status==="open"&&p.status!=="AWAITING_PAYMENT")await log(db,t,c,o.id,"CHECKOUT_READY",p.status,"AWAITING_PAYMENT");return "APPLIED";
   }
   if(p.payment_intent_id&&p.payment_intent_id!==v.paymentIntentId||!p.payment_intent_id&&v.operationId!==original.id)return freeze(db,t,x,c);
   if(v.status==="succeeded"){
    if(v.amountReceivedMinor!==Number(p.amount_minor)||!hold)return freeze(db,t,x,c);
    if(p.status==="SUCCEEDED")return Number(p.captured_minor)===v.amountReceivedMinor?"APPLIED":freeze(db,t,x,c);
    if(hold.status==="RELEASED"){await db.query("UPDATE inventory SET review_required=true WHERE tenant_id=$1 AND sku_id=$2",[t,o.sku_id]);return freeze(db,t,x,c);}
    if(!["ACTIVE","CLOSING"].includes(hold.status))return freeze(db,t,x,c);
    await db.query("UPDATE inventory SET reserved=reserved-$3,on_hand=on_hand-$3,committed_lifetime=committed_lifetime+$3 WHERE tenant_id=$1 AND sku_id=$2",[t,o.sku_id,hold.quantity]);
    await db.query("UPDATE reservations SET status='COMMITTED' WHERE tenant_id=$1 AND id=$2",[t,hold.id]);
    await db.query("UPDATE payments SET payment_intent_id=$3,captured_minor=$4,status='SUCCEEDED',checkout_url=NULL WHERE tenant_id=$1 AND id=$2",[t,p.id,v.paymentIntentId,v.amountReceivedMinor]);
    await db.query("UPDATE orders SET status='PAID' WHERE tenant_id=$1 AND id=$2",[t,o.id]);await state(db,t,op.id,"SUCCEEDED");await touch(db,t,x);await log(db,t,c,o.id,"STOCK_COMMITTED",hold.status,"COMMITTED");await log(db,t,c,o.id,"PAYMENT_CONFIRMED",o.status,"PAID","ORDER",v.amountReceivedMinor);await queueRead(db,t,x,c);return "APPLIED";
   }
   if(p.status==="SUCCEEDED")return v.status==="canceled"?freeze(db,t,x,c):"APPLIED";
   if(v.status==="canceled"&&v.amountReceivedMinor===0&&p.checkout_status==="expired"&&hold&&["ACTIVE","CLOSING"].includes(hold.status)){
    const reason=hold.close_reason??"EXPIRED";await db.query("UPDATE reservations SET status='RELEASED' WHERE tenant_id=$1 AND id=$2",[t,hold.id]);await db.query("UPDATE inventory SET reserved=reserved-$3 WHERE tenant_id=$1 AND sku_id=$2",[t,o.sku_id,hold.quantity]);await db.query("UPDATE payments SET status='CANCELED_NO_PAY',checkout_url=NULL WHERE tenant_id=$1 AND id=$2",[t,p.id]);await db.query("UPDATE orders SET status=$3 WHERE tenant_id=$1 AND id=$2",[t,o.id,reason]);await state(db,t,op.id,"CANCELED");await touch(db,t,x);await log(db,t,c,o.id,"PAYMENT_NO_PAY",o.status,reason);return "APPLIED";
   }
   if(p.status==="CANCELED_NO_PAY")return "APPLIED";
   // Non-success is not proof of no-pay while checkout may still be open.
   await db.query("UPDATE payments SET payment_intent_id=$3,status='VERIFYING' WHERE tenant_id=$1 AND id=$2",[t,p.id,v.paymentIntentId]);await touch(db,t,x);return "RECONCILE";
  });
 }
 async applyRefundScan(c:JobClaim,ctx:OperationContext,scan:{complete:true;refunds:RefundObservation[]}):Promise<ApplyResult>{
  if(!scan.complete)return "RECONCILE";const t=ctx.tenantId;if(c.job.tenantId!==null&&(c.job.tenantId!==t||c.job.operationId!==ctx.operationId))return "REVIEW_REQUIRED";
  return tx(this.pool,async db=>{
   const x=await lockContext(db,t,ctx.operationId);if(!x||!await validLease(db,c,true))return "STALE_LEASE";if(Number(x.p.version)!==ctx.revision)return "RECONCILE";
   const stored=(await db.query<{id:string;provider_id:string|null;amount_minor:string;status:string;operation_id:string|null;first_possible_submit_at:Date|null}>("SELECT r.id,r.provider_id,r.amount_minor,r.status,op.id AS operation_id,op.first_possible_submit_at FROM refunds r LEFT JOIN operations op ON op.tenant_id=r.tenant_id AND op.refund_id=r.id WHERE r.tenant_id=$1 AND r.payment_id=$2",[t,x.p.id])).rows;
   const seen=new Set<string>();
   for(const v of scan.refunds){const parsed=ProviderObservation.parse(v);if(parsed.kind!=="REFUND"||v.account!==x.p.account||v.paymentIntentId!==x.p.payment_intent_id||v.expectedRevision!==ctx.revision||seen.has(v.refundId))return freeze(db,t,x,c);seen.add(v.refundId);
    const match=stored.find(r=>r.provider_id===v.refundId||v.operationId&&r.operation_id===v.operationId);
    if(!match||!match.first_possible_submit_at||Number(match.amount_minor)!==v.amountMinor||match.provider_id&&match.provider_id!==v.refundId||match.status==="SUCCEEDED"&&v.status!=="succeeded"||["REQUESTED","APPROVED","REJECTED","WITHDRAWN","EXPIRED"].includes(match.status)||["FAILED","CANCELED"].includes(match.status)&&v.status==="succeeded")return freeze(db,t,x,c);
   }
   if(stored.some(r=>r.status==="SUCCEEDED"&&(!r.provider_id||!seen.has(r.provider_id))))return freeze(db,t,x,c);
   return "APPLIED";
  });
 }
 async recordProviderFailure(c:JobClaim,ctx:OperationContext,f:ProviderFailure):Promise<ApplyResult>{
  if(c.job.tenantId!==null&&(c.job.tenantId!==ctx.tenantId||c.job.operationId!==ctx.operationId))return "REVIEW_REQUIRED";
  return tx(this.pool,async db=>{
   const x=await lockContext(db,ctx.tenantId,ctx.operationId);if(!x||!await validLease(db,c,true))return "STALE_LEASE";
   if(Number(x.p.version)!==ctx.revision)return "RECONCILE";
   if(f.kind==="MISMATCH")return freeze(db,ctx.tenantId,x,c);
   if(!x.op.first_possible_submit_at)return "RECONCILE";
   if(x.r&&["SUCCEEDED","FAILED","CANCELED","REJECTED","WITHDRAWN","EXPIRED"].includes(x.r.status)||!x.r&&["SUCCEEDED","CANCELED_NO_PAY"].includes(x.p.status))return "APPLIED";
   // Even transport rejection is treated conservatively until a canonical terminal observation.
   if(x.r&&["SUBMITTING","UNKNOWN","PENDING"].includes(x.r.status)){
    await db.query("UPDATE refunds SET status='UNKNOWN',last_checked_at=clock_timestamp(),next_check_at=clock_timestamp()+interval '5 seconds' WHERE tenant_id=$1 AND id=$2",[ctx.tenantId,x.r.id]);
    if(x.r.status!=="UNKNOWN")await log(db,ctx.tenantId,c,x.r.id,"REFUND_UNKNOWN",x.r.status,"UNKNOWN","REFUND",Number(x.r.amount_minor));
   }
   if(!x.r&&x.p.status!=="SUCCEEDED")await db.query("UPDATE payments SET status='VERIFYING' WHERE tenant_id=$1 AND id=$2",[ctx.tenantId,x.p.id]);
   await state(db,ctx.tenantId,x.op.id,"UNKNOWN");await touch(db,ctx.tenantId,x);await queueRead(db,ctx.tenantId,x,c);return "APPLIED";
  });
 }
 async runSweep(c:JobClaim,limit:number){
  if(c.job.kind==="HOLD_SWEEP"){
   const bound=Math.max(1,Math.min(limit,100));
   const due=(await this.pool.query<{tenant_id:string;order_id:string}>("SELECT tenant_id,order_id FROM reservations WHERE status='ACTIVE' AND expires_at<=clock_timestamp() ORDER BY expires_at LIMIT $1",[bound])).rows;
   let processed=0;
   for(const d of due)await tx(this.pool,async db=>{
    const o=await lockOrder(db,d.tenant_id,d.order_id);await lockStock(db,d.tenant_id,o);const h=await reservation(db,d.tenant_id,o.id);
    const p=o.status==="PAYMENT_PENDING"?await lockPayment(db,d.tenant_id,o.id):null;
    if(!await validLease(db,c,true)||!h||h.status!=="ACTIVE"||h.expires_at>await clock(db))return;
    const op=await closeReservation(db,d.tenant_id,o,h,p,"EXPIRED",c.job.correlationId);
    await log(db,d.tenant_id,c,o.id,op?"PAYMENT_VERIFYING":"STOCK_RELEASED",o.status,op?"PAYMENT_PENDING":"EXPIRED");processed++;
   });
   return {processed,more:due.length===bound};
  }
  if(c.job.kind!=="APPROVAL_SWEEP")return {processed:0,more:false};
  const due=(await this.pool.query<{tenant_id:string;id:string;order_id:string}>("SELECT r.tenant_id,r.id,p.order_id FROM refunds r JOIN payments p ON p.tenant_id=r.tenant_id AND p.id=r.payment_id WHERE r.status='REQUESTED' AND r.expires_at<=clock_timestamp() ORDER BY r.expires_at LIMIT $1",[Math.max(1,Math.min(limit,100))])).rows;
  let processed=0;
  for(const d of due)await tx(this.pool,async db=>{const o=await lockOrder(db,d.tenant_id,d.order_id),p=await lockPayment(db,d.tenant_id,o.id),r=await lockRefund(db,d.tenant_id,d.id);if(!await validLease(db,c,true)||r.status!=="REQUESTED"||r.expires_at>await clock(db))return;
   await db.query("UPDATE refunds SET status='EXPIRED' WHERE tenant_id=$1 AND id=$2",[d.tenant_id,r.id]);await db.query("UPDATE payments SET held_minor=held_minor-$3,version=version+1 WHERE tenant_id=$1 AND id=$2",[d.tenant_id,p.id,r.amount_minor]);await db.query("UPDATE orders SET version=version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[d.tenant_id,o.id]);await log(db,d.tenant_id,c,r.id,"REFUND_EXPIRED","REQUESTED","EXPIRED","REFUND");processed++;
  });return {processed,more:due.length===Math.max(1,Math.min(limit,100))};
 }
 async scheduleSweeps(){
  await tx(this.pool,async db=>{
   await enqueue(db,null,"HOLD_SWEEP","00000000-0000-4000-8000-000000000001",null,"periodic","sweep:holds",true);
   await enqueue(db,null,"APPROVAL_SWEEP","00000000-0000-4000-8000-000000000002",null,"periodic","sweep:approvals",true);
  });
 }
 async finish(c:JobClaim,result:JobFinish){return tx(this.pool,async db=>{
  if(!await validLease(db,c,true))return false;
  const status=result.kind==="DONE"?"DONE":result.kind==="QUARANTINE"?"QUARANTINED":"QUEUED";
  await db.query("UPDATE jobs SET state=$2,lease_token=NULL,lease_until=NULL,last_error=$3,next_run_at=COALESCE($4::timestamptz,next_run_at) WHERE id=$1",[c.job.jobId,status,result.kind==="DONE"?null:result.code,result.kind==="RETRY"?result.nextRunAt:null]);
  if(c.job.kind==="INBOX_PROCESS")await db.query("UPDATE webhook_inbox SET status=$2 WHERE id=$1",[c.job.targetId,status==="DONE"?"PROCESSED":status==="QUARANTINED"?"QUARANTINED":"RECEIVED"]);
  return true;
 });}
}
