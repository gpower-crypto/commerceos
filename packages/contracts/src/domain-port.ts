import { z } from "zod";
import { Id, Instant, Version, Job, InboxEvent, Operation, OperationKind, OperationState, Receipt, Role } from "./schemas.js";
import { Mutation, ParamsHash, ProviderKey, ProviderObservation, RefundObservation, ProviderFailure, DispatchGrant } from "./provider.js";

export type ActorContext = Readonly<{tenantId:string;actorId:string;roles:readonly z.infer<typeof Role>[];requestId:string}>;
export const JobClaim = z.strictObject({job:Job,leaseToken:Id,leaseUntil:Instant,attempt:z.number().int().min(1)});
export type JobClaim=z.infer<typeof JobClaim>;
// The event is already signature-verified by W2; hints alone are NEVER authorization or canonical state.
// Charge.refunded is a payment-level reconciliation hint (payment_intent from signed charge).
export const VerifiedEventHint=z.strictObject({event:InboxEvent,checkoutSessionId:z.string().regex(/^cs_/).nullable(),paymentIntentId:z.string().regex(/^pi_/).nullable(),refundId:z.string().regex(/^re_/).nullable(),operationHint:Id.nullable()}).refine(h=>h.event.status==="RECEIVED" && (h.event.eventType.startsWith("checkout.")?h.checkoutSessionId===h.event.objectId:h.event.eventType.startsWith("payment_intent.")?h.paymentIntentId===h.event.objectId:h.event.eventType.startsWith("refund.")?h.refundId===h.event.objectId:h.event.objectId.startsWith("ch_")),{message:"Invalid received event identity"});
export type VerifiedEventHint=z.infer<typeof VerifiedEventHint>;
export interface WebhookInboxPort {
 // One DB transaction: insert unique (account,eventId), durable inbox row UUID and INBOX_PROCESS job.
 // Replay returns existing identity; no new business effect. 2xx only after commit.
 ingestVerifiedEvent(hint:VerifiedEventHint):Promise<{kind:"STORED"|"DUPLICATE";inboxId:string;jobId:string}>;
}
export const OperationContext=z.strictObject({
 tenantId:Id,orderId:Id,paymentId:Id,refundId:Id.nullable(),operationId:Id,kind:OperationKind,checkoutCreateOperationId:Id,
 state:OperationState.optional(),revision:Version,account:z.string().min(1),reservationExpiresAt:Instant,
 checkoutSessionId:z.string().regex(/^cs_/).nullable(),paymentIntentId:z.string().regex(/^pi_/).nullable(),refundIdAtProvider:z.string().regex(/^re_/).nullable(),
 firstPossibleSubmitAt:Instant.nullable(),mutation:Mutation.nullable(),paramsHash:ParamsHash.nullable(),key:ProviderKey.nullable()
}).refine(c=>c.mutation===null?(c.paramsHash===null&&c.key===null):(c.mutation.kind===c.kind&&c.mutation.intent.operationId===c.operationId&&c.paramsHash!==null&&c.key!==null),{message:"Inconsistent persisted operation context"});
export type OperationContext=z.infer<typeof OperationContext>;
export type ClaimWork =
 | {kind:"INBOX";hint:VerifiedEventHint}
 | {kind:"OPERATION";context:OperationContext}
 | {kind:"SWEEP";sweep:"HOLD_SWEEP"|"APPROVAL_SWEEP"}
 | {kind:"STALE_LEASE"|"MISSING"};
export type ApplyResult="APPLIED"|"RECONCILE"|"STALE_LEASE"|"REVIEW_REQUIRED";
export type LookupResult={kind:"FOUND";context:OperationContext}|{kind:"UNMAPPED"|"STALE_LEASE"|"MISMATCH"};
export type JobFinish={kind:"DONE"}|{kind:"RETRY";code:string;nextRunAt:string}|{kind:"QUARANTINE";code:string};
export interface DurableJobPort {
 claim(jobId?:string):Promise<JobClaim|null>;
 // Every load/lookup is fenced by claim. Context is persisted server data, never event-supplied tenant.
 loadClaim(claim:JobClaim):Promise<ClaimWork>;
 // Resolve known account/object mapping without trusting webhook metadata or financial fields.
 findMappedOperation(claim:JobClaim,reference:{account:string;kind:"CHECKOUT"|"PAYMENT"|"REFUND";objectId:string}):Promise<LookupResult>;
 // Canonical provider read first for an unmapped object; null-revision lookup is not a mutation. Local mapping wins;
 // metadata only supplies a candidate, and DB verifies account/object IDs/immutable intent before linking.
 lookupOperation(claim:JobClaim,observation:ProviderObservation):Promise<LookupResult>;
 // Charge.refunded hints are resolved by retrieving the referenced PaymentIntent, not trusting charge totals.
 // Fresh DB clock + lease token + domain row locks + persisted mutation/hash/key + eligibility.
 // Returns stored mutation and permit atomically, or null. First-possible-send timestamp is persisted here.
 authorizeDispatch(claim:JobClaim,operationId:string,paramsHash:string,timeoutMs:number):Promise<DispatchGrant|null>;
 // No apply from lookup-only observation (null revision); re-read against found revision.
 // Recheck context mapping, claim, aggregate revision and business state in the transaction.
 applyObservation(claim:JobClaim,context:OperationContext,observation:ProviderObservation):Promise<ApplyResult>;
 // Only after all pages of canonical refund listing were retrieved for one payment and revision.
 // Partial/error scans cannot prove absence. Unknown refunds / contradictory totals trigger review.
 applyRefundScan(claim:JobClaim,context:OperationContext,scan:{complete:true;refunds:z.infer<typeof RefundObservation>[]}):Promise<ApplyResult>;
 // Record ambiguous / proven pre-execution rejection / mismatch as business state, not just job failure.
 // Unknown and mismatch retain holds; definite rejection releases only when domain proves safe.
 recordProviderFailure(claim:JobClaim,context:OperationContext,failure:z.infer<typeof ProviderFailure>):Promise<ApplyResult>;
 // Sweep bounded due records; domain schedules durable expiry/approval/reconciliation work.
 runSweep(claim:JobClaim,limit:number):Promise<{processed:number;more:boolean}>;
 // Token-fenced job completion; inbox processing status updated atomically when applicable.
 finish(claim:JobClaim,result:JobFinish):Promise<boolean>;
}
export interface CheckoutCommandPort {
 startCheckout(actor:ActorContext,orderId:string,idempotencyKey:string,expectedVersion?:number):Promise<{receipt:z.infer<typeof Receipt>;jobId:string}>;
}
export interface OperationQueryPort {
 // Tenant membership and role revalidated in W1. Missing/foreign indistinguishable.
 getOperation(actor:ActorContext,operationId:string):Promise<z.infer<typeof Operation>|null>;
 // Finance-only; coalesced read-only work, never a new mutating provider operation.
 requestReconciliation(actor:ActorContext,orderId:string,idempotencyKey:string):Promise<z.infer<typeof Receipt>>;
}
