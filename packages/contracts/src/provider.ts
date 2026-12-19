import { z } from "zod";
import { Id, Currency, PositiveMoney, Money, Quantity, Instant, Version } from "./schemas.js";
export const ProviderKey = z.string().min(1).max(255);
export const CheckoutIntent = z.strictObject({operationId:Id,tenantId:Id,orderId:Id,skuName:z.string().min(1),quantity:Quantity,unitPriceMinor:PositiveMoney,currency:Currency,expiresAt:Instant,successUrl:z.url(),cancelUrl:z.url()});
export const RefundIntent = z.strictObject({operationId:Id,paymentIntentId:z.string().regex(/^pi_/),amountMinor:PositiveMoney,currency:Currency});
const base = {account:z.string().min(1),livemode:z.literal(false),observedAt:Instant,expectedRevision:Version};
export const CheckoutObservation = z.strictObject({...base,kind:z.literal("CHECKOUT"),sessionId:z.string().regex(/^cs_/),paymentIntentId:z.string().regex(/^pi_/).nullable(),operationId:Id,amountMinor:Money,currency:Currency,status:z.enum(["open","complete","expired"]),url:z.url().nullable()});
export const PaymentObservation = z.strictObject({...base,kind:z.literal("PAYMENT"),paymentIntentId:z.string().regex(/^pi_/),operationId:Id,amountMinor:Money,amountReceivedMinor:Money,currency:Currency,status:z.enum(["requires_payment_method","requires_confirmation","requires_action","processing","requires_capture","canceled","succeeded"])});
export const RefundObservation = z.strictObject({...base,kind:z.literal("REFUND"),refundId:z.string().regex(/^re_/),paymentIntentId:z.string().regex(/^pi_/),operationId:Id.nullable(),amountMinor:PositiveMoney,currency:Currency,status:z.enum(["pending","requires_action","succeeded","failed","canceled"])});
export const ProviderObservation = z.discriminatedUnion("kind",[CheckoutObservation,PaymentObservation,RefundObservation]);
export type CheckoutIntent=z.infer<typeof CheckoutIntent>;
export type RefundIntent=z.infer<typeof RefundIntent>;
export type CheckoutObservation=z.infer<typeof CheckoutObservation>;
export type PaymentObservation=z.infer<typeof PaymentObservation>;
export type RefundObservation=z.infer<typeof RefundObservation>;
export type ProviderObservation=z.infer<typeof ProviderObservation>;
export type ProviderResult<T> = {kind:"OBSERVED";value:T}|{kind:"DEFINITIVE_REJECTION";code:string}|{kind:"AMBIGUOUS";code:string};
// Only the shared runner may obtain this context, after transactional lease/intent revalidation.
// Adapter checks deadline immediately before network submission; no automatic mutating retry.
export const DispatchPermit = z.strictObject({jobId:Id,leaseToken:Id,operationId:Id,key:ProviderKey,paramsHash:z.string().regex(/^[0-9a-f]{64}$/),firstPossibleSubmitAt:Instant,leaseUntil:Instant,dispatchNotAfter:Instant,timeoutMs:z.number().int().positive().max(10000)});
export type DispatchPermit=z.infer<typeof DispatchPermit>;
export const SAFE_RETRY_MS=20*60*60*1000;
export const DISPATCH_MARGIN_MS=30_000;
export function dispatchWindow(input:{nowMs:number;leaseUntilMs:number;firstPossibleSubmitMs:number;timeoutMs:number}):number|null {
 const {nowMs,leaseUntilMs,firstPossibleSubmitMs,timeoutMs}=input;
 if(![nowMs,leaseUntilMs,firstPossibleSubmitMs,timeoutMs].every(Number.isSafeInteger)||timeoutMs<=0||timeoutMs>10000||nowMs<firstPossibleSubmitMs) return null;
 const deadline=Math.min(leaseUntilMs,firstPossibleSubmitMs+SAFE_RETRY_MS)-DISPATCH_MARGIN_MS-timeoutMs;
 return nowMs<deadline?deadline:null;
}
// Pure arithmetic only; not authority to dispatch. W1 must verify token and immutable DB intent, W2 must fence and use bounded IO.
export interface StripePort {
 createCheckout(intent:CheckoutIntent,permit:DispatchPermit):Promise<ProviderResult<CheckoutObservation>>;
 expireCheckout(sessionId:string,permit:DispatchPermit):Promise<ProviderResult<CheckoutObservation>>;
 retrieveCheckout(id:string,revision:number):Promise<ProviderResult<CheckoutObservation>>;
 retrievePayment(id:string,revision:number):Promise<ProviderResult<PaymentObservation>>;
 createRefund(intent:RefundIntent,permit:DispatchPermit):Promise<ProviderResult<RefundObservation>>;
 retrieveRefund(id:string,revision:number):Promise<ProviderResult<RefundObservation>>;
 listRefunds(paymentIntentId:string,cursor:string|null,revision:number):Promise<ProviderResult<{items:RefundObservation[];nextCursor:string|null}>>;
 findCheckoutByIntent(operationId:string,cursor:string|null,revision:number):Promise<ProviderResult<{items:CheckoutObservation[];nextCursor:string|null}>>;
}
