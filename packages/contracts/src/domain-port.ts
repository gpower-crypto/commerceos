import type { Job, Receipt, ProviderObservation, DispatchPermit } from "./index.js";
export type ActorContext = Readonly<{tenantId:string;actorId:string;roles:readonly ("viewer"|"operator"|"finance")[];requestId:string}>;
export type JobClaim = Readonly<{job:Job;leaseToken:string;leaseUntil:string;attempt:number}>;
export interface DurableJobPort {
 claim(jobId?:string):Promise<JobClaim|null>;
 // Verify current lease, operation/immutable hash, business eligibility, horizon and DB clock atomically.
 authorizeDispatch(claim:JobClaim,operationId:string,paramsHash:string,timeoutMs:number):Promise<DispatchPermit|null>;
 // Both operations must reject stale tokens. applyObservation guards local revision and tenant mapping.
 applyObservation(claim:JobClaim,observation:ProviderObservation):Promise<"APPLIED"|"RECONCILE"|"STALE_LEASE"|"REVIEW_REQUIRED">;
 finish(claim:JobClaim,result:{kind:"DONE"|"RETRY"|"QUARANTINE";code?:string;nextRunAt?:string}):Promise<boolean>;
}
export interface CheckoutCommandPort {
 startCheckout(actor:ActorContext,orderId:string,idempotencyKey:string,expectedVersion?:number):Promise<{receipt:Receipt;jobId:string}>;
}
