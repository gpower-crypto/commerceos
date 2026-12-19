import { z } from "zod";
import { Id, Currency, PositiveMoney, Money, Quantity, Instant, Version } from "./schemas.js";

export const STRIPE_SDK_VERSION = "23.4.0";
export const STRIPE_API_VERSION = "2026-12-16.endive";
export const ProviderKey = z.string().min(1).max(255);
export const ParamsHash = z.string().regex(/^[0-9a-f]{64}$/);
export const CheckoutIntent = z.strictObject({operationId:Id,tenantId:Id,orderId:Id,skuName:z.string().min(1),quantity:Quantity,unitPriceMinor:PositiveMoney,currency:Currency,expiresAt:Instant,paymentMethodConfiguration:z.string().regex(/^pmc_[A-Za-z0-9_]+$/),successUrl:z.url(),cancelUrl:z.url()});
export const RefundIntent = z.strictObject({operationId:Id,paymentIntentId:z.string().regex(/^pi_/),amountMinor:PositiveMoney,currency:Currency});
export const ExpireIntent = z.strictObject({operationId:Id,sessionId:z.string().regex(/^cs_/)});
export const Mutation = z.discriminatedUnion("kind",[
 z.strictObject({kind:z.literal("CHECKOUT_CREATE"),intent:CheckoutIntent}),
 z.strictObject({kind:z.literal("CHECKOUT_EXPIRE"),intent:ExpireIntent}),
 z.strictObject({kind:z.literal("REFUND_SUBMIT"),intent:RefundIntent})
]);
export type Mutation = z.infer<typeof Mutation>;
// Fixed order and field set; persist canonical bytes and their SHA-256 before any provider call.
// W2 maps these exact immutable terms to the pinned Stripe API; fixed provider defaults are part of v1 mapping.
export function canonicalMutation(input:Mutation):string {
 const m=Mutation.parse(input);
 switch(m.kind){
  case "CHECKOUT_CREATE": {const i=m.intent;return JSON.stringify(["commerceos/stripe/v1",m.kind,i.operationId,i.tenantId,i.orderId,i.skuName,i.quantity,i.unitPriceMinor,i.currency,i.expiresAt,i.paymentMethodConfiguration,i.successUrl,i.cancelUrl]);}
  case "CHECKOUT_EXPIRE": return JSON.stringify(["commerceos/stripe/v1",m.kind,m.intent.operationId,m.intent.sessionId]);
  case "REFUND_SUBMIT": {const i=m.intent;return JSON.stringify(["commerceos/stripe/v1",m.kind,i.operationId,i.paymentIntentId,i.amountMinor,i.currency]);}
 }
}
const base = {account:z.string().min(1),livemode:z.literal(false),observedAt:Instant,expectedRevision:Version.nullable()};
// Null revision means lookup-only read before mapping; never eligible for domain mutation.
// Metadata may be absent or untrusted. W1 validates candidate against persisted intent/account/object IDs.
export const CheckoutObservation = z.strictObject({...base,kind:z.literal("CHECKOUT"),sessionId:z.string().regex(/^cs_/),paymentIntentId:z.string().regex(/^pi_/).nullable(),operationId:Id.nullable(),amountMinor:Money,currency:Currency,status:z.enum(["open","complete","expired"]),url:z.url().nullable()});
export const PaymentObservation = z.strictObject({...base,kind:z.literal("PAYMENT"),paymentIntentId:z.string().regex(/^pi_/),operationId:Id.nullable(),amountMinor:Money,amountReceivedMinor:Money,currency:Currency,status:z.enum(["requires_payment_method","requires_confirmation","requires_action","processing","requires_capture","canceled","succeeded"])});
export const RefundObservation = z.strictObject({...base,kind:z.literal("REFUND"),refundId:z.string().regex(/^re_/),paymentIntentId:z.string().regex(/^pi_/),operationId:Id.nullable(),amountMinor:PositiveMoney,currency:Currency,status:z.enum(["pending","requires_action","succeeded","failed","canceled"])});
export const ProviderObservation = z.discriminatedUnion("kind",[CheckoutObservation,PaymentObservation,RefundObservation]);
export type CheckoutIntent=z.infer<typeof CheckoutIntent>;
export type RefundIntent=z.infer<typeof RefundIntent>;
export type CheckoutObservation=z.infer<typeof CheckoutObservation>;
export type PaymentObservation=z.infer<typeof PaymentObservation>;
export type RefundObservation=z.infer<typeof RefundObservation>;
export type ProviderObservation=z.infer<typeof ProviderObservation>;
export const ProviderFailure = z.discriminatedUnion("kind",[
 z.strictObject({kind:z.literal("DEFINITIVE_REJECTION"),code:z.string().min(1)}),
 z.strictObject({kind:z.literal("AMBIGUOUS"),code:z.string().min(1)}),
 z.strictObject({kind:z.literal("MISMATCH"),code:z.string().min(1)})
]);
export type ProviderFailure = z.infer<typeof ProviderFailure>;
export type ProviderResult<T> = {kind:"OBSERVED";value:T}|ProviderFailure;
export const DispatchPermit = z.strictObject({jobId:Id,leaseToken:Id,operationId:Id,kind:z.enum(["CHECKOUT_CREATE","CHECKOUT_EXPIRE","REFUND_SUBMIT"]),key:ProviderKey,paramsHash:ParamsHash,expectedRevision:Version,issuedAt:Instant,firstPossibleSubmitAt:Instant,leaseUntil:Instant,dispatchNotAfter:Instant,timeoutMs:z.number().int().positive().max(10000)});
export type DispatchPermit=z.infer<typeof DispatchPermit>;
export const DispatchGrant = z.strictObject({permit:DispatchPermit,mutation:Mutation}).refine(g=>g.permit.kind===g.mutation.kind && g.permit.operationId===g.mutation.intent.operationId,{message:"Dispatch grant does not match immutable operation"});
export type DispatchGrant=z.infer<typeof DispatchGrant>;
export const SAFE_RETRY_MS=20*60*60*1000;
export const DISPATCH_MARGIN_MS=30_000;
export function dispatchWindow(input:{nowMs:number;leaseUntilMs:number;firstPossibleSubmitMs:number;timeoutMs:number}):number|null {
 const {nowMs,leaseUntilMs,firstPossibleSubmitMs,timeoutMs}=input;
 if(![nowMs,leaseUntilMs,firstPossibleSubmitMs,timeoutMs].every(Number.isSafeInteger)||timeoutMs<=0||timeoutMs>10000||nowMs<firstPossibleSubmitMs) return null;
 const deadline=Math.min(leaseUntilMs,firstPossibleSubmitMs+SAFE_RETRY_MS)-DISPATCH_MARGIN_MS-timeoutMs;
 return Number.isSafeInteger(deadline)&&nowMs<deadline?deadline:null;
}
// Final local defense only. This cannot prove lease ownership, immutable DB hash or current eligibility.
// Start monotonic clock BEFORE the authorization transaction; pass elapsed time immediately before transport.
// Reject negative elapsed, clock reversal, mismatch and an over-long or expired permit. No SDK auto retry.
export function canDispatch(input:{grant:DispatchGrant;jobId:string;leaseToken:string;computedParamsHash:string;wallNowMs:number;elapsedSinceAuthorizationStartMs:number}):boolean {
 const parsed=DispatchGrant.safeParse(input.grant);if(!parsed.success)return false;
 const {permit:p}=parsed.data;
 const issued=Date.parse(p.issuedAt), first=Date.parse(p.firstPossibleSubmitAt), lease=Date.parse(p.leaseUntil), expiry=Date.parse(p.dispatchNotAfter);
 const maxDeadline=dispatchWindow({nowMs:issued,leaseUntilMs:lease,firstPossibleSubmitMs:first,timeoutMs:p.timeoutMs});
 const wall=input.wallNowMs,elapsed=input.elapsedSinceAuthorizationStartMs;
 return p.jobId===input.jobId && p.leaseToken===input.leaseToken && p.paramsHash===input.computedParamsHash &&
  maxDeadline!==null && Number.isFinite(expiry) && expiry<=maxDeadline && expiry>issued &&
  Number.isSafeInteger(wall) && wall>=issued && wall<expiry &&
  Number.isFinite(elapsed) && elapsed>=0 && elapsed<expiry-issued;
}
export interface StripePort {
 createCheckout(intent:CheckoutIntent,permit:DispatchPermit):Promise<ProviderResult<CheckoutObservation>>;
 expireCheckout(intent:z.infer<typeof ExpireIntent>,permit:DispatchPermit):Promise<ProviderResult<CheckoutObservation>>;
 retrieveCheckout(id:string,revision:number|null):Promise<ProviderResult<CheckoutObservation>>;
 retrievePayment(id:string,revision:number|null):Promise<ProviderResult<PaymentObservation>>;
 createRefund(intent:RefundIntent,permit:DispatchPermit):Promise<ProviderResult<RefundObservation>>;
 retrieveRefund(id:string,revision:number|null):Promise<ProviderResult<RefundObservation>>;
 listRefunds(paymentIntentId:string,cursor:string|null,revision:number):Promise<ProviderResult<{items:RefundObservation[];nextCursor:string|null}>>;
 findCheckoutByIntent(input:{operationId:string;createdAfter: string;createdBefore:string;cursor:string|null;revision:number}):Promise<ProviderResult<{items:CheckoutObservation[];nextCursor:string|null}>>;
}
