import Stripe from "stripe";
import { STRIPE_API_VERSION, CheckoutObservation, PaymentObservation, RefundObservation, canonicalMutation, canDispatch, Id } from "../../../packages/contracts/src/index.js";
import type { StripePort, DispatchPermit, Mutation, ProviderResult, CheckoutIntent, RefundIntent, JobClaim, DurableJobPort, DispatchGrant } from "../../../packages/contracts/src/index.js";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

const objectId=(v:string|{id:string}|null|undefined)=>typeof v==="string"?v:v?.id??null;
const operationId=(v:unknown)=>{const parsed=Id.safeParse(v);return parsed.success?parsed.data:null;};
const mismatch={kind:"MISMATCH",code:"INVALID_PROVIDER_OBSERVATION"} as const;
const ambiguous={kind:"AMBIGUOUS",code:"PROVIDER_REQUEST_UNCONFIRMED"} as const;
type Schema<T>={safeParse(input:unknown):{success:true;data:T}|{success:false}};
function checked<T>(schema:Schema<T>,input:unknown):ProviderResult<T>{const p=schema.safeParse(input);return p.success?{kind:"OBSERVED",value:p.data}:mismatch;}
const sandboxClients=new WeakSet<Stripe>();
export function sandboxStripe(secret:string):Stripe{
 if(!secret.startsWith("sk_test_")&&!secret.startsWith("rk_test_"))throw new Error("Only sandbox Stripe keys are allowed");
 const client=new Stripe(secret,{apiVersion:STRIPE_API_VERSION,maxNetworkRetries:0,timeout:10000});sandboxClients.add(client);return client;
}
export class StripeAdapter implements StripePort{
 constructor(private readonly stripe:Stripe,private readonly account:string,private readonly cardOnlyConfiguration:string){
  if(!sandboxClients.has(stripe))throw new Error("Expected sandbox client");
  if(!/^pmc_[A-Za-z0-9_]+$/.test(cardOnlyConfiguration))throw new Error("Verified card-only payment method configuration required");
 }
 private base(livemode:boolean,revision:number|null){return {account:this.account,livemode,expectedRevision:revision,observedAt:new Date().toISOString()};}
 private checkout(s:Stripe.Checkout.Session,revision:number|null){return checked(CheckoutObservation,{...this.base(s.livemode,revision),kind:"CHECKOUT",sessionId:s.id,paymentIntentId:objectId(s.payment_intent),operationId:operationId(s.metadata?.operationId),amountMinor:s.amount_total,currency:s.currency?.toUpperCase(),status:s.status,url:s.url});}
 private payment(p:Stripe.PaymentIntent,revision:number|null){return checked(PaymentObservation,{...this.base(p.livemode,revision),kind:"PAYMENT",paymentIntentId:p.id,operationId:operationId(p.metadata.operationId),amountMinor:p.amount,amountReceivedMinor:p.amount_received,currency:p.currency.toUpperCase(),status:p.status});}
 // Refund objects in this API have no livemode field; client is sandbox-only, and domain validates canonical payment/account mapping.
 private refund(r:Stripe.Refund,revision:number|null){return checked(RefundObservation,{...this.base(false,revision),kind:"REFUND",refundId:r.id,paymentIntentId:objectId(r.payment_intent),operationId:operationId(r.metadata?.operationId),amountMinor:r.amount,currency:r.currency.toUpperCase(),status:r.status});}
 private async attempt<T>(fn:()=>Promise<ProviderResult<T>>):Promise<ProviderResult<T>>{try{return await fn();}catch{return ambiguous;}}
 // Defense in depth: this only checks local permit fields; runner must obtain fresh DB grant.
 private valid(mutation:Mutation,permit:DispatchPermit){const hash=createHash("sha256").update(canonicalMutation(mutation)).digest("hex");return canDispatch({grant:{mutation,permit},jobId:permit.jobId,leaseToken:permit.leaseToken,computedParamsHash:hash,wallNowMs:Date.now(),elapsedSinceAuthorizationStartMs:0});}
 private options(p:DispatchPermit):Stripe.RequestOptions{return {idempotencyKey:p.key,timeout:p.timeoutMs,maxNetworkRetries:0};}
 async createCheckout(intent:CheckoutIntent,permit:DispatchPermit){
  if(intent.paymentMethodConfiguration!==this.cardOnlyConfiguration||!this.valid({kind:"CHECKOUT_CREATE",intent},permit))return {kind:"AMBIGUOUS",code:"DISPATCH_DENIED"} as const;
  return this.attempt(async()=>this.checkout(await this.stripe.checkout.sessions.create({mode:"payment",payment_method_configuration:intent.paymentMethodConfiguration,line_items:[{quantity:intent.quantity,price_data:{currency:"usd",unit_amount:intent.unitPriceMinor,product_data:{name:intent.skuName}}}],expires_at:Math.floor(Date.parse(intent.expiresAt)/1000),success_url:intent.successUrl,cancel_url:intent.cancelUrl,metadata:{operationId:intent.operationId,tenantId:intent.tenantId,orderId:intent.orderId},payment_intent_data:{capture_method:"automatic",metadata:{operationId:intent.operationId,tenantId:intent.tenantId,orderId:intent.orderId}}},this.options(permit)),permit.expectedRevision));
 }
 async expireCheckout(intent:{operationId:string;sessionId:string},permit:DispatchPermit){
  if(!this.valid({kind:"CHECKOUT_EXPIRE",intent},permit))return {kind:"AMBIGUOUS",code:"DISPATCH_DENIED"} as const;
  return this.attempt(async()=>this.checkout(await this.stripe.checkout.sessions.expire(intent.sessionId,{},this.options(permit)),permit.expectedRevision));
 }
 async retrieveCheckout(id:string,revision:number|null){return this.attempt(async()=>this.checkout(await this.stripe.checkout.sessions.retrieve(id),revision));}
 async retrievePayment(id:string,revision:number|null){return this.attempt(async()=>this.payment(await this.stripe.paymentIntents.retrieve(id),revision));}
 async createRefund(intent:RefundIntent,permit:DispatchPermit){
  if(!this.valid({kind:"REFUND_SUBMIT",intent},permit))return {kind:"AMBIGUOUS",code:"DISPATCH_DENIED"} as const;
  return this.attempt(async()=>this.refund(await this.stripe.refunds.create({payment_intent:intent.paymentIntentId,amount:intent.amountMinor,metadata:{operationId:intent.operationId}},this.options(permit)),permit.expectedRevision));
 }
 async retrieveRefund(id:string,revision:number|null){return this.attempt(async()=>this.refund(await this.stripe.refunds.retrieve(id),revision));}
 async listRefunds(paymentIntentId:string,cursor:string|null,revision:number){
  return this.attempt(async()=>{const page=await this.stripe.refunds.list({payment_intent:paymentIntentId,limit:100,...(cursor?{starting_after:cursor}:{})});const items=[];for(const r of page.data){const observed=this.refund(r,revision);if(observed.kind!=="OBSERVED")return observed;items.push(observed.value);}const nextCursor=page.has_more?page.data.at(-1)?.id??null:null;if(page.has_more&&!nextCursor)return mismatch;return {kind:"OBSERVED",value:{items,nextCursor}};});
 }
 async findCheckoutByIntent(input:{operationId:string;createdAfter:string;createdBefore:string;cursor:string|null;revision:number}){
  return this.attempt(async()=>{const page=await this.stripe.checkout.sessions.list({created:{gte:Math.floor(Date.parse(input.createdAfter)/1000),lte:Math.ceil(Date.parse(input.createdBefore)/1000)},limit:100,...(input.cursor?{starting_after:input.cursor}:{})});const items=[];for(const s of page.data){if(s.metadata?.operationId!==input.operationId)continue;const observed=this.checkout(s,input.revision);if(observed.kind!=="OBSERVED")return observed;items.push(observed.value);}const nextCursor=page.has_more?page.data.at(-1)?.id??null:null;if(page.has_more&&!nextCursor)return mismatch;return {kind:"OBSERVED",value:{items,nextCursor}};});
 }
}
// One dispatch path, callable from scheduler or immediate request. Recovery orchestration follows separately.
// No inference that a failed/absent provider call released financial holds.
export async function dispatchClaim(domain:DurableJobPort,stripe:StripePort,claim:JobClaim,operationId:string,paramsHash:string,timeoutMs:number){
 const started=performance.now();const grant=await domain.authorizeDispatch(claim,operationId,paramsHash,timeoutMs);
 if(!grant)return {kind:"DENIED"} as const;
 const hash=createHash("sha256").update(canonicalMutation(grant.mutation)).digest("hex");
 if(grant.permit.operationId!==operationId||hash!==paramsHash||!canDispatch({grant,jobId:claim.job.jobId,leaseToken:claim.leaseToken,computedParamsHash:hash,wallNowMs:Date.now(),elapsedSinceAuthorizationStartMs:performance.now()-started}))return {kind:"DENIED"} as const;
 return send(stripe,grant);
}
function send(stripe:StripePort,g:DispatchGrant){switch(g.mutation.kind){case "CHECKOUT_CREATE":return stripe.createCheckout(g.mutation.intent,g.permit);case "CHECKOUT_EXPIRE":return stripe.expireCheckout(g.mutation.intent,g.permit);case "REFUND_SUBMIT":return stripe.createRefund(g.mutation.intent,g.permit);}}

// Verify the configured sandbox account and card-only payment-method configuration before serving.
export async function verifySandboxConfiguration(stripe:Stripe,expectedAccount:string,configurationId:string){
 if(!sandboxClients.has(stripe))throw Error("Sandbox client required");
 const account=await stripe.accounts.retrieve(expectedAccount);
 if(account.id!==expectedAccount)throw Error("Stripe account mismatch");
 const config=await stripe.paymentMethodConfigurations.retrieve(configurationId);
 const data=config as unknown as Record<string,unknown>;
 if(data.id!==configurationId||data.active!==true||data.livemode!==false)throw Error("Inactive or mismatched payment-method configuration");
 const methods=Object.entries(data).filter(([,v])=>v!==null&&typeof v==="object"&&"display_preference" in v);
 const enabled=methods.filter(([,v])=>{const m=v as {available?:boolean;display_preference?:{value?:string}};return m.display_preference?.value==="on";}).map(([k])=>k);
 if(enabled.length!==1||enabled[0]!=="card"||(data.card as {available?:boolean}|undefined)?.available!==true)throw Error("Payment method configuration must enable card only");
 return {account:account.id,configurationId};
}
