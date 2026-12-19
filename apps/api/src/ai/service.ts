import type {createPool} from "../../../../packages/db/src/pool.js";
type Pool=ReturnType<typeof createPool>;
import {randomUUID} from "node:crypto";
import {AiCase,AiProposal,AiConfirm,AiSnapshot,AI_POLICY_VERSION} from "../../../../packages/contracts/src/ai.js";
import type {AiResult,AiSnapshot as Snapshot,AiProposal as Proposal} from "../../../../packages/contracts/src/ai.js";
import type {ActorContext} from "../../../../packages/contracts/src/index.js";
import {DomainError} from "../../../../packages/domain/src/errors.js";
import {tx,member,requireRole,command,clock} from "../../../../packages/db/src/transaction.js";
import type {DB} from "../../../../packages/db/src/transaction.js";
import {lockOrder,lockPayment,requestRefundInTransaction} from "../../../../packages/db/src/commerce.js";
import {digest,evaluateCase} from "./engine.js";
import type {ProposalModel} from "./model.js";
type ProposalRow={id:string;actor_id:string;input_hash:string;order_id:string;payment_id:string;order_version:string;payment_version:string;proposal:unknown;expires_at:Date;consumed_refund_id:string|null};
function signature(tenant:string,actor:string,s:Snapshot,p:Omit<Proposal,"fingerprint">){
 return "sha256:"+digest(["commerceos/ai-proposal/v1",tenant,actor,p.id,s.orderId,s.paymentId,s.orderVersion,s.paymentVersion,p.amountMinor,p.currency,p.reason,p.note,p.policyVersion,p.expiresAt,p.evidence.map(e=>[e.id,e.label,e.fact])]);
}
function snapshot(o:{id:string;version:string;status:string},p:{id:string;version:string;status:string;captured_minor:string;held_minor:string;refunded_minor:string;review_required:boolean;active_refund_id:string|null}|null):Snapshot{
 return AiSnapshot.parse({orderId:o.id,paymentId:p?.id??null,orderVersion:Number(o.version),paymentVersion:p?Number(p.version):null,orderStatus:o.status,paymentStatus:p?.status??null,refundableMinor:p?Number(p.captured_minor)-Number(p.held_minor)-Number(p.refunded_minor):0,eligible:o.status==="PAID"&&p?.status==="SUCCEEDED"&&!p.review_required&&!p.active_refund_id});
}
async function readOrder(db:DB,a:ActorContext,id:string){
 const o=(await db.query<{id:string;version:string;status:string}>("SELECT id,version,status FROM orders WHERE tenant_id=$1 AND id=$2",[a.tenantId,id])).rows[0];if(!o)throw new DomainError("NOT_FOUND");
 const p=(await db.query<{id:string;version:string;status:string;captured_minor:string;held_minor:string;refunded_minor:string;review_required:boolean;active_refund_id:string|null}>("SELECT id,version,status,captured_minor,held_minor,refunded_minor,review_required,active_refund_id FROM payments WHERE tenant_id=$1 AND order_id=$2",[a.tenantId,id])).rows[0]??null;
 return snapshot(o,p);
}
function priorResult(row:ProposalRow,hash:string):AiResult{if(row.input_hash!==hash)throw new DomainError("IDEMPOTENCY_MISMATCH");return {kind:"PROPOSAL",proposal:AiProposal.parse(row.proposal)};}
export class AiProposalService{
 private active=0;
 private readonly limits=new Map<string,{count:number;until:number}>();
 constructor(readonly pool:Pool,private readonly model:ProposalModel){}
 availability(){return {enabled:true,mode:this.model.mode};}
 private acquire(actor:string){
  const now=Date.now();for(const [id,x] of this.limits)if(x.until<=now)this.limits.delete(id);
  const x=this.limits.get(actor);if(this.active>=2||(x&&x.count>=5)||(!x&&this.limits.size>=10000))throw new DomainError("RATE_LIMITED");
  if(x)x.count++;else this.limits.set(actor,{count:1,until:now+60000});this.active++;
 }
 async propose(a:ActorContext,orderId:string,key:string,raw:unknown):Promise<AiResult>{
  const input=AiCase.parse(raw),hash=digest([orderId,input.caseText,input.attestedAmountMinor,input.attestedReason]);
  const initial=await tx(this.pool,async db=>{await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");requireRole(await member(db,a),"operator");
   const old=(await db.query<ProposalRow>("SELECT * FROM ai_proposals WHERE tenant_id=$1 AND actor_id=$2 AND request_key=$3",[a.tenantId,a.actorId,key])).rows[0];
   if(old)return {prior:priorResult(old,hash)} as const;
   return {context:await readOrder(db,a,orderId)} as const;
  });
  if("prior" in initial&&initial.prior)return initial.prior;
  const context=initial.context;
  this.acquire(a.actorId);
  let decision:Awaited<ReturnType<typeof evaluateCase>>;
  try{decision=await evaluateCase(this.model,input,context);}finally{this.active--;}
  if(decision.kind==="ABSTAIN")return decision;
  return tx<AiResult>(this.pool,async db=>{
   requireRole(await member(db,a),"operator");
   // Same-key concurrent proposals serialize before any aggregate locks. No external IO in tx.
   await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify(["ai-proposal",a.tenantId,a.actorId,key])]);
   const old=(await db.query<ProposalRow>("SELECT * FROM ai_proposals WHERE tenant_id=$1 AND actor_id=$2 AND request_key=$3",[a.tenantId,a.actorId,key])).rows[0];if(old)return priorResult(old,hash);
   const o=await lockOrder(db,a.tenantId,orderId),p=await lockPayment(db,a.tenantId,orderId),current=snapshot(o,p);
   if(!current.eligible||current.orderVersion!==context.orderVersion||current.paymentVersion!==context.paymentVersion||current.paymentId!==context.paymentId||decision.amountMinor>current.refundableMinor)return {kind:"ABSTAIN",code:"STALE_CONTEXT",trace:decision.trace};
   const now=await clock(db),terms:Omit<Proposal,"fingerprint">={id:randomUUID(),orderId,amountMinor:decision.amountMinor,currency:"USD",reason:decision.reason,note:"Operator-attested adjustment; AI-assisted proposal. Independent finance approval required.",policyVersion:AI_POLICY_VERSION,evidence:decision.evidence,expiresAt:new Date(now.getTime()+10*60*1000).toISOString(),trace:decision.trace};
   const proposal=AiProposal.parse({...terms,fingerprint:signature(a.tenantId,a.actorId,current,terms)});
   await db.query("INSERT INTO ai_proposals(tenant_id,id,actor_id,request_key,input_hash,order_id,payment_id,order_version,payment_version,proposal,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",[a.tenantId,proposal.id,a.actorId,key,hash,orderId,p.id,current.orderVersion,current.paymentVersion,JSON.stringify(proposal),proposal.expiresAt]);
   return {kind:"PROPOSAL",proposal};
  });
 }
 async evidenceForRefund(a:ActorContext,refundId:string):Promise<Proposal|null>{
  return tx(this.pool,async db=>{await member(db,a);
   const r=(await db.query("SELECT id FROM refunds WHERE tenant_id=$1 AND id=$2",[a.tenantId,refundId])).rows[0];if(!r)throw new DomainError("NOT_FOUND");
   const row=(await db.query<ProposalRow>("SELECT * FROM ai_proposals WHERE tenant_id=$1 AND consumed_refund_id=$2",[a.tenantId,refundId])).rows[0];return row?AiProposal.parse(row.proposal):null;
  });
 }
 async confirm(a:ActorContext,id:string,key:string,raw:unknown){
  const body=AiConfirm.parse(raw);
  return tx(this.pool,async db=>{requireRole(await member(db,a),"operator");
   return command(db,a,"POST /ai/proposals/"+id+"/request",key,body,201,async()=>{
    const t=a.tenantId,prior=(await db.query<ProposalRow>("SELECT * FROM ai_proposals WHERE tenant_id=$1 AND id=$2 AND actor_id=$3",[t,id,a.actorId])).rows[0];if(!prior)throw new DomainError("NOT_FOUND");
    const o=await lockOrder(db,t,prior.order_id),p=await lockPayment(db,t,prior.order_id);
    const row=(await db.query<ProposalRow>("SELECT * FROM ai_proposals WHERE tenant_id=$1 AND id=$2 AND actor_id=$3 FOR UPDATE",[t,id,a.actorId])).rows[0]!;const proposal=AiProposal.parse(row.proposal),now=await clock(db),s=snapshot(o,p);
    if(row.consumed_refund_id||row.expires_at<=now||proposal.expiresAt!==row.expires_at.toISOString()||proposal.id!==id||proposal.orderId!==o.id||p.id!==row.payment_id||s.orderVersion!==Number(row.order_version)||s.paymentVersion!==Number(row.payment_version)||!s.eligible||proposal.amountMinor>s.refundableMinor||proposal.fingerprint!==body.fingerprint||proposal.fingerprint!==signature(t,a.actorId,s,proposal))throw new DomainError("STALE_APPROVAL");
    const receipt=await requestRefundInTransaction(db,a,o.id,{amountMinor:proposal.amountMinor,reason:proposal.reason,note:proposal.note},id);
    await db.query("UPDATE ai_proposals SET consumed_refund_id=$3,consumed_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[t,id,receipt.resourceId]);
    return receipt;
   });
  });
 }
}
