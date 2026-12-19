import type { DurableJobPort,StripePort,OperationContext,JobClaim,ProviderObservation,ProviderResult,ApplyResult,RefundObservation } from "../../../packages/contracts/src/index.js";
import {canDispatch,canonicalMutation} from "../../../packages/contracts/src/index.js";
import {createHash} from "node:crypto";
import {performance} from "node:perf_hooks";
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
type ReadResult=ProviderResult<ProviderObservation>;
const next=()=>new Date(Date.now()+5000).toISOString();
export class Runner{
 constructor(private readonly domain:DurableJobPort,private readonly stripe:StripePort){}
 async runOne(jobId?:string,immediate=false){
  const c=await this.domain.claim(jobId);if(!c)return false;
  try{
   const work=await this.domain.loadClaim(c);
   if(work.kind==="STALE_LEASE")return false;
   if(work.kind==="MISSING"){await this.domain.finish(c,{kind:"QUARANTINE",code:"MISSING_WORK"});return true;}
   if(work.kind==="SWEEP"){const out=await this.domain.runSweep(c,50);await this.domain.finish(c,out.more?{kind:"RETRY",code:"MORE_DUE",nextRunAt:next()}:{kind:"DONE"});return true;}
   if(work.kind==="INBOX"){await this.inbox(c,work.hint);return true;}
   if(work.kind!=="OPERATION")return false;
   const ctx=work.context;
   if(c.job.kind==="CHECKOUT_CREATE"||c.job.kind==="CHECKOUT_EXPIRE"||c.job.kind==="REFUND_SUBMIT"){
    if(ctx.state&&["SUCCEEDED","FAILED","CANCELED","REVIEW_REQUIRED"].includes(ctx.state)){await this.domain.finish(c,{kind:"DONE"});return true;}
    // Read first after any possible send. Only a fully traversed, successful read with no
    // match can reach the same-key retry path; W1 independently enforces deadline and authority.
    if(ctx.firstPossibleSubmitAt){if(immediate){await this.retry(c,"DURABLE_RECOVERY");return true;}await this.reconcile(c,ctx,true);return true;}
    if(c.job.kind==="REFUND_SUBMIT"){
     const scan=await this.scan(c,ctx);if(scan!=="APPLIED"){await this.complete(c,scan);return true;}
    }
    await this.dispatch(c,ctx,immediate);return true;
   }
   await this.reconcile(c,ctx);return true;
  }catch{await this.retry(c,"WORKER_EXCEPTION");return true;}
 }
 private async dispatch(c:JobClaim,ctx:OperationContext,immediate=false){
  if(!ctx.paramsHash){await this.retry(c,"MISSING_INTENT");return;}
  const started=performance.now(),g=await this.domain.authorizeDispatch(c,ctx.operationId,ctx.paramsHash,immediate?3500:10000);
  if(!g){
   const fresh=await this.domain.loadClaim(c);
   if(fresh.kind==="OPERATION"&&fresh.context.state&&["SUCCEEDED","FAILED","CANCELED","REVIEW_REQUIRED"].includes(fresh.context.state)){await this.domain.finish(c,{kind:"DONE"});return;}
   await this.retry(c,"DISPATCH_DENIED");return;
  }
  const revised={...ctx,revision:g.permit.expectedRevision,firstPossibleSubmitAt:g.permit.firstPossibleSubmitAt};
  if(g.permit.operationId!==ctx.operationId||g.permit.paramsHash!==ctx.paramsHash||!canDispatch({grant:g,jobId:c.job.jobId,leaseToken:c.leaseToken,computedParamsHash:hash(canonicalMutation(g.mutation)),wallNowMs:Date.now(),elapsedSinceAuthorizationStartMs:performance.now()-started})){await this.retry(c,"DEADLINE");return;}
  const result=await (g.mutation.kind==="CHECKOUT_CREATE"?this.stripe.createCheckout(g.mutation.intent,g.permit):g.mutation.kind==="CHECKOUT_EXPIRE"?this.stripe.expireCheckout(g.mutation.intent,g.permit):this.stripe.createRefund(g.mutation.intent,g.permit));
  await this.handle(c,revised,result);
 }
 private async retry(c:JobClaim,code:string){const delay=[5000,30000,120000,300000][Math.min(c.attempt-1,3)]??300000;await this.domain.finish(c,{kind:"RETRY",code,nextRunAt:new Date(Date.now()+delay+Math.floor(Math.random()*1000)).toISOString()});}
 private async complete(c:JobClaim,result:ApplyResult){if(result==="APPLIED"||result==="REVIEW_REQUIRED")await this.domain.finish(c,{kind:"DONE"});else if(result==="RECONCILE")await this.retry(c,"RECONCILE");}
 private async handle(c:JobClaim,ctx:OperationContext,result:ReadResult){
  if(result.kind==="OBSERVED"){
   const outcome=await this.domain.applyObservation(c,ctx,result.value);
   const v=result.value,read=c.job.kind==="PAYMENT_RECONCILE"||c.job.kind==="REFUND_RECONCILE";
   const pending=v.kind==="REFUND"?["pending","requires_action"].includes(v.status):v.kind==="CHECKOUT"?v.status!=="expired":!["succeeded","canceled"].includes(v.status);
   if(outcome==="APPLIED"&&read&&pending)await this.retry(c,"PROVIDER_PENDING");
   else await this.complete(c,outcome);
  }
  else {const outcome=await this.domain.recordProviderFailure(c,ctx,result);if(outcome==="REVIEW_REQUIRED")await this.complete(c,outcome);else await this.retry(c,result.code);}
 }
 private async scan(c:JobClaim,ctx:OperationContext):Promise<ApplyResult>{
  if(!ctx.paymentIntentId)return "RECONCILE";
  const refunds:RefundObservation[]=[],seen=new Set<string>();let cursor:string|null=null;
  for(let pages=0;pages<100;pages++){
   const result=await this.stripe.listRefunds(ctx.paymentIntentId,cursor,ctx.revision);
   if(result.kind!=="OBSERVED"){if(result.kind==="MISMATCH")return this.domain.recordProviderFailure(c,ctx,result);return "RECONCILE";}
   refunds.push(...result.value.items);cursor=result.value.nextCursor;
   if(!cursor)return this.domain.applyRefundScan(c,ctx,{complete:true,refunds});
   if(seen.has(cursor))return "RECONCILE";seen.add(cursor);
  }return "RECONCILE";
 }
 private async reconcile(c:JobClaim,ctx:OperationContext,allowRetry=false){
  if(ctx.refundId){
   if(ctx.refundIdAtProvider){await this.handle(c,ctx,await this.stripe.retrieveRefund(ctx.refundIdAtProvider,ctx.revision));return;}
   if(!ctx.paymentIntentId){await this.retry(c,"MISSING_PAYMENT");return;}
   let cursor:string|null=null,match:RefundObservation|null=null;const seen=new Set<string>(),all:RefundObservation[]=[];
   for(let i=0;i<100;i++){const r=await this.stripe.listRefunds(ctx.paymentIntentId,cursor,ctx.revision);if(r.kind!=="OBSERVED"){await this.retry(c,r.code);return;}all.push(...r.value.items);for(const v of r.value.items)if(v.operationId===ctx.operationId){if(match){await this.handle(c,ctx,{kind:"MISMATCH",code:"MULTIPLE_REFUNDS"});return;}match=v;}cursor=r.value.nextCursor;if(!cursor){const outcome=await this.domain.applyRefundScan(c,ctx,{complete:true,refunds:all});if(outcome!=="APPLIED"){await this.complete(c,outcome);return;}if(match)await this.handle(c,ctx,{kind:"OBSERVED",value:match});else if(allowRetry&&c.job.kind==="REFUND_SUBMIT")await this.dispatch(c,ctx);else await this.retry(c,"REFUND_UNCONFIRMED");return;}if(seen.has(cursor))break;seen.add(cursor);}
   await this.retry(c,"INCOMPLETE_SCAN");return;
  }
  if(allowRetry&&c.job.kind==="CHECKOUT_EXPIRE"&&ctx.checkoutSessionId){
   const current=await this.stripe.retrieveCheckout(ctx.checkoutSessionId,ctx.revision);
   if(current.kind==="OBSERVED"&&current.value.status==="open")await this.dispatch(c,ctx);else await this.handle(c,ctx,current);return;
  }
  if(ctx.paymentIntentId){
   const r=await this.stripe.retrievePayment(ctx.paymentIntentId,ctx.revision);
   if(r.kind==="OBSERVED"&&r.value.status==="succeeded"){const scan=await this.scan(c,ctx);if(scan!=="APPLIED"){await this.complete(c,scan);return;}await this.handle(c,ctx,r);return;}
   if(r.kind==="OBSERVED"&&ctx.checkoutSessionId){
    const session=await this.stripe.retrieveCheckout(ctx.checkoutSessionId,ctx.revision);
    if(session.kind!=="OBSERVED"){await this.handle(c,ctx,session);return;}
    const applied=await this.domain.applyObservation(c,ctx,session.value);
    if(applied!=="APPLIED"){await this.complete(c,applied);return;}
    const updated=await this.domain.loadClaim(c);
    if(updated.kind!=="OPERATION"){await this.retry(c,"STALE_CONTEXT");return;}
    await this.handle(c,updated.context,await this.stripe.retrievePayment(ctx.paymentIntentId,updated.context.revision));return;
   }
   await this.handle(c,ctx,r);return;
  }
  if(ctx.checkoutSessionId){await this.handle(c,ctx,await this.stripe.retrieveCheckout(ctx.checkoutSessionId,ctx.revision));return;}
  if(ctx.firstPossibleSubmitAt){
   let cursor:string|null=null,found:ProviderObservation|null=null;const seen=new Set<string>();
   for(let i=0;i<100;i++){const result=await this.stripe.findCheckoutByIntent({operationId:ctx.checkoutCreateOperationId,createdAfter:new Date(Date.parse(ctx.firstPossibleSubmitAt)-60000).toISOString(),createdBefore:new Date().toISOString(),cursor,revision:ctx.revision});if(result.kind!=="OBSERVED"){await this.retry(c,result.code);return;}for(const v of result.value.items){if(found){await this.handle(c,ctx,{kind:"MISMATCH",code:"MULTIPLE_CHECKOUTS"});return;}found=v;}cursor=result.value.nextCursor;if(!cursor){if(found)await this.handle(c,ctx,{kind:"OBSERVED",value:found});else if(allowRetry&&c.job.kind==="CHECKOUT_CREATE")await this.dispatch(c,ctx);else await this.retry(c,"CHECKOUT_UNCONFIRMED");return;}if(seen.has(cursor))break;seen.add(cursor);}
  }
  await this.retry(c,"CHECKOUT_UNCONFIRMED");
 }
 private async inbox(c:JobClaim,hint:import("../../../packages/contracts/src/index.js").VerifiedEventHint){
  const kind=hint.refundId?"REFUND":hint.checkoutSessionId?"CHECKOUT":"PAYMENT";
  const id=hint.refundId??hint.checkoutSessionId??hint.paymentIntentId;if(!id){await this.retry(c,"MISSING_PROVIDER_ID");return;}
  const retrieve=(revision:number|null):Promise<ReadResult>=>kind==="REFUND"?this.stripe.retrieveRefund(id,revision):kind==="CHECKOUT"?this.stripe.retrieveCheckout(id,revision):this.stripe.retrievePayment(id,revision);
  let mapped=await this.domain.findMappedOperation(c,{account:hint.event.account,kind,objectId:id});
  if(mapped.kind==="UNMAPPED"){
   const r=await retrieve(null);if(r.kind!=="OBSERVED"){if(r.kind==="MISMATCH"||c.attempt>=10)await this.domain.finish(c,{kind:"QUARANTINE",code:r.code});else await this.retry(c,r.code);return;}
   mapped=await this.domain.lookupOperation(c,r.value);
   if(mapped.kind==="UNMAPPED"&&r.value.kind==="REFUND"){
    const payment=await this.domain.findMappedOperation(c,{account:r.value.account,kind:"PAYMENT",objectId:r.value.paymentIntentId});
    if(payment.kind==="FOUND"){await this.complete(c,await this.scan(c,payment.context));return;}
   }
  }
  if(mapped.kind!=="FOUND"){if(mapped.kind==="MISMATCH"||c.attempt>=10)await this.domain.finish(c,{kind:"QUARANTINE",code:mapped.kind});else await this.retry(c,mapped.kind);return;}
  const ctx=mapped.context;
  // Charge.refunded events require a complete provider refund scan, not trusting webhook totals.
  if(hint.event.eventType==="charge.refunded"){await this.complete(c,await this.scan(c,ctx));return;}
  await this.handle(c,ctx,await retrieve(ctx.revision));
 }
}
