// Deterministic provider for isolated local review and tests only. No network or real Stripe keys.
import {randomUUID} from "node:crypto";
import type {StripePort,CheckoutIntent,RefundIntent,DispatchPermit,CheckoutObservation,PaymentObservation,RefundObservation,ProviderResult} from "../../../packages/contracts/src/index.js";
export class TestProvider implements StripePort{
 readonly checkouts=new Map<string,CheckoutObservation>();readonly payments=new Map<string,PaymentObservation>();readonly refunds=new Map<string,RefundObservation>();
 readonly keys=new Map<string,{hash:string;id:string}>();
 nextRefundStatus:RefundObservation["status"]="succeeded";mutationCalls=0;refundCalls=0;
 constructor(readonly account="simulated-local",readonly origin="http://127.0.0.1:4173"){if(process.env.NODE_ENV!=="test"||process.env.COMMERCEOS_TEST_AUTH!=="1")throw Error("Test provider disabled");}
 private base(revision:number|null){return {account:this.account,livemode:false as const,observedAt:new Date().toISOString(),expectedRevision:revision};}
 private observe<T extends {expectedRevision:number|null}>(value:T|undefined,revision:number|null):ProviderResult<T>{return value?{kind:"OBSERVED",value:{...value,expectedRevision:revision}}:{kind:"AMBIGUOUS",code:"SIMULATED_NOT_FOUND"};}
 async createCheckout(i:CheckoutIntent,p:DispatchPermit):Promise<ProviderResult<CheckoutObservation>>{
  this.mutationCalls++;const prior=this.keys.get(p.key);if(prior)return prior.hash===p.paramsHash?this.observe(this.checkouts.get(prior.id),p.expectedRevision):{kind:"MISMATCH",code:"KEY_CHANGED"};
  const id="cs_test_"+randomUUID(),v:CheckoutObservation={...this.base(p.expectedRevision),kind:"CHECKOUT",sessionId:id,paymentIntentId:null,operationId:i.operationId,amountMinor:i.quantity*i.unitPriceMinor,currency:"USD",status:"open",url:this.origin+"/__review/checkout/"+id};this.checkouts.set(id,v);this.keys.set(p.key,{id,hash:p.paramsHash});return this.observe(v,p.expectedRevision);
 }
 async expireCheckout(i:{sessionId:string;operationId:string},p:DispatchPermit):Promise<ProviderResult<CheckoutObservation>>{
  this.mutationCalls++;const v=this.checkouts.get(i.sessionId);if(!v)return {kind:"AMBIGUOUS",code:"SIMULATED_NOT_FOUND"};
  if(v.status==="open"){v.status="expired";v.url=null;}
  return this.observe(v,p.expectedRevision);
 }
 async retrieveCheckout(id:string,r:number|null){return this.observe(this.checkouts.get(id),r);}
 async retrievePayment(id:string,r:number|null){return this.observe(this.payments.get(id),r);}
 async createRefund(i:RefundIntent,p:DispatchPermit):Promise<ProviderResult<RefundObservation>>{
  this.mutationCalls++;this.refundCalls++;const prior=this.keys.get(p.key);if(prior)return prior.hash===p.paramsHash?this.observe(this.refunds.get(prior.id),p.expectedRevision):{kind:"MISMATCH",code:"KEY_CHANGED"};
  const id="re_test_"+randomUUID(),v:RefundObservation={...this.base(p.expectedRevision),kind:"REFUND",refundId:id,paymentIntentId:i.paymentIntentId,operationId:i.operationId,amountMinor:i.amountMinor,currency:"USD",status:this.nextRefundStatus};
  this.refunds.set(id,v);this.keys.set(p.key,{id,hash:p.paramsHash});return this.observe(v,p.expectedRevision);
 }
 async retrieveRefund(id:string,r:number|null){return this.observe(this.refunds.get(id),r);}
 async listRefunds(pi:string,cursor:string|null,r:number){const items=[...this.refunds.values()].filter(v=>v.paymentIntentId===pi).sort((a,b)=>a.refundId.localeCompare(b.refundId));const start=cursor?items.findIndex(v=>v.refundId===cursor)+1:0;const part=items.slice(start,start+2);return {kind:"OBSERVED" as const,value:{items:part.map(v=>({...v,expectedRevision:r})),nextCursor:start+2<items.length?part.at(-1)!.refundId:null}};}
 async findCheckoutByIntent(i:{operationId:string;cursor:string|null;revision:number}){const items=[...this.checkouts.values()].filter(v=>v.operationId===i.operationId);return {kind:"OBSERVED" as const,value:{items:items.map(v=>({...v,expectedRevision:i.revision})),nextCursor:null}};}
 // Direct fixture controls, never used by production server.
 pay(sessionId:string,forceContradiction=false){const c=this.checkouts.get(sessionId);if(!c||(!forceContradiction&&c.status!=="open"))throw Error("Checkout not open");
  const id=c.paymentIntentId??"pi_test_"+randomUUID(),p:PaymentObservation={...this.base(null),kind:"PAYMENT",paymentIntentId:id,operationId:c.operationId,amountMinor:c.amountMinor,amountReceivedMinor:c.amountMinor,currency:"USD",status:"succeeded"};c.paymentIntentId=id;c.status="complete";c.url=null;this.payments.set(id,p);return p;
 }
}
