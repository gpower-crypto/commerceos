import { describe,it,expect } from "vitest";
import { createHash } from "node:crypto";
import { ApprovalTerms,canonicalApproval,canonicalMutation,DispatchGrant,canDispatch,dispatchWindow,VerifiedEventHint,OperationContext,ProviderObservation,SAFE_RETRY_MS,STRIPE_API_VERSION,STRIPE_SDK_VERSION,RefundObservation } from "../packages/contracts/src/index.js";
import type { DurableJobPort,WebhookInboxPort,OperationQueryPort,CheckoutCommandPort,StripePort,JobClaim,Mutation } from "../packages/contracts/src/index.js";
import { ids,job,event,refundObservation,approvalTerms,fingerprint,now,holdExpiry } from "./fixtures/commerce.js";
import { sessions,orderByRole,approvalsByRole,refundDetails,pages,foreignIds,operations,accessErrors } from "./fixtures/operator.js";

const hash=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
const refundMutation:Mutation={kind:"REFUND_SUBMIT",intent:{operationId:ids.operation,paymentIntentId:"pi_fixture",amountMinor:3000,currency:"USD"}};
const paramsHash=hash(canonicalMutation(refundMutation));
const issued=Date.parse(now);
const leaseUntil="2026-12-19T10:02:00Z";
const deadline=dispatchWindow({nowMs:issued,leaseUntilMs:Date.parse(leaseUntil),firstPossibleSubmitMs:issued,timeoutMs:10000});
if(deadline===null)throw new Error("Invalid fixture deadline");
const grant=DispatchGrant.parse({permit:{jobId:ids.job,leaseToken:ids.lease,operationId:ids.operation,kind:"REFUND_SUBMIT",key:"cos:refund:"+ids.operation,paramsHash,expectedRevision:5,issuedAt:now,firstPossibleSubmitAt:now,leaseUntil,dispatchNotAfter:new Date(deadline).toISOString(),timeoutMs:10000},mutation:refundMutation});
const context=OperationContext.parse({tenantId:ids.tenant,orderId:ids.order,paymentId:ids.payment,refundId:ids.refund,operationId:ids.operation,kind:"REFUND_SUBMIT",checkoutCreateOperationId:"80000000-0000-4000-8000-000000000002",revision:5,account:"sandbox-config-1",reservationExpiresAt:holdExpiry,checkoutSessionId:"cs_test_fixture",paymentIntentId:"pi_fixture",refundIdAtProvider:null,firstPossibleSubmitAt:now,mutation:refundMutation,paramsHash,key:grant.permit.key});
const claim:JobClaim={job,leaseToken:ids.lease,leaseUntil,attempt:1};
const inboxId="80000000-0000-4000-8000-000000000003",inboxJobId="90000000-0000-4000-8000-000000000002";
const inboxClaim:JobClaim={...claim,job:{...job,kind:"INBOX_PROCESS",jobId:inboxJobId,tenantId:null,targetId:inboxId,operationId:null}};
const hint=VerifiedEventHint.parse({event,checkoutSessionId:null,paymentIntentId:"pi_fixture",refundId:"re_fixture",operationHint:ids.operation});
const validInput={grant,jobId:ids.job,leaseToken:ids.lease,computedParamsHash:paramsHash,wallNowMs:issued+100,elapsedSinceAuthorizationStartMs:100};

// Compile-time and executable handoff only: fakes implement the actual interfaces.
// This does NOT verify DB fencing, tenant authorization, Stripe side effects or durable recovery.
function mockDomain():DurableJobPort & WebhookInboxPort & OperationQueryPort & CheckoutCommandPort{
 const seen=new Set<string>();
 return {
  async ingestVerifiedEvent(h){const key=h.event.account+":"+h.event.eventId;const duplicate=seen.has(key);seen.add(key);return {kind:duplicate?"DUPLICATE":"STORED",inboxId,jobId:inboxJobId}},
  async claim(jobId){return jobId===inboxJobId?inboxClaim:claim},
  async loadClaim(c){return c.job.kind==="INBOX_PROCESS"?{kind:"INBOX",hint}:{kind:"OPERATION",context}},
  async findMappedOperation(){return {kind:"FOUND",context}},
  async lookupOperation(){return {kind:"FOUND",context}},
  async authorizeDispatch(c){return c.job.kind==="INBOX_PROCESS"?null:grant},
  async applyObservation(){return "APPLIED"},
  async applyRefundScan(){return "APPLIED"},
  async recordProviderFailure(){return "APPLIED"},
  async runSweep(){return {processed:0,more:false}},
  async finish(){return true},
  async getOperation(){return operations.unknown},
  async requestReconciliation(){return {resourceId:ids.order,operationId:ids.operation,acceptedAt:now}},
  async startCheckout(){return {receipt:{resourceId:ids.order,operationId:ids.operation,acceptedAt:now},jobId:ids.job}}
 };
}
function mockProvider():StripePort{
 const failure={kind:"AMBIGUOUS",code:"FIXTURE_ONLY"} as const;
 return {
  async createCheckout(){return failure},async expireCheckout(){return failure},async retrieveCheckout(){return failure},async retrievePayment(){return failure},
  async createRefund(){return {kind:"OBSERVED",value:RefundObservation.parse(refundObservation)}},
  async retrieveRefund(id,revision){return {kind:"OBSERVED",value:RefundObservation.parse({...refundObservation,refundId:id,expectedRevision:revision})}},async listRefunds(){return {kind:"OBSERVED",value:{items:[],nextCursor:null}}},async findCheckoutByIntent(){return {kind:"OBSERVED",value:{items:[],nextCursor:null}}}
 };
}
describe("cross-workstream contracts",()=>{
 it("connects webhook ingestion, durable claim, stored intent, provider and guarded observation",async()=>{
  const domain=mockDomain(),stripe=mockProvider();
  const stored=await domain.ingestVerifiedEvent(hint);expect(stored.kind).toBe("STORED");
  expect(await domain.ingestVerifiedEvent(hint)).toEqual({...stored,kind:"DUPLICATE"});
  const inbox=await domain.claim(stored.jobId);if(!inbox)throw new Error("No inbox claim");
  const inboxWork=await domain.loadClaim(inbox);if(inboxWork.kind!=="INBOX")throw new Error("No inbox hint");
  const lookupRead=await stripe.retrieveRefund(inboxWork.hint.refundId??"",null);if(lookupRead.kind!=="OBSERVED")throw new Error("No canonical lookup");
  expect(lookupRead.value.expectedRevision).toBeNull();
  const mapped=await domain.lookupOperation(inbox,lookupRead.value);if(mapped.kind!=="FOUND")throw new Error("No mapping");
  const current=await stripe.retrieveRefund(lookupRead.value.refundId,mapped.context.revision);if(current.kind!=="OBSERVED")throw new Error("No current observation");
  expect(await domain.applyObservation(inbox,mapped.context,current.value)).toBe("APPLIED");
  expect(await domain.authorizeDispatch(inbox,context.operationId,paramsHash,10000)).toBeNull();
  expect(await domain.finish(inbox,{kind:"DONE"})).toBe(true);
  // Separately exercise the persisted refund-submission job; inbox never authorizes a new mutation.
  const c=await domain.claim(ids.job);expect(c).not.toBeNull();if(!c)throw new Error("No fixture claim");
  const work=await domain.loadClaim(c);expect(work.kind).toBe("OPERATION");if(work.kind!=="OPERATION")throw new Error("No fixture work");
  const g=await domain.authorizeDispatch(c,work.context.operationId,paramsHash,10000);if(!g||g.mutation.kind!=="REFUND_SUBMIT")throw new Error("No fixture grant");
  const result=await stripe.createRefund(g.mutation.intent,g.permit);expect(result.kind).toBe("OBSERVED");if(result.kind!=="OBSERVED")throw new Error("No fixture observation");
  expect(await domain.applyObservation(c,work.context,result.value)).toBe("APPLIED");
  expect(await domain.finish(c,{kind:"DONE"})).toBe(true);
 });
 it("separates untrusted lookup-only reads, mapping and full refund scan",async()=>{
  const domain=mockDomain(),stripe=mockProvider();
  const observation=ProviderObservation.parse({...refundObservation,expectedRevision:null,operationId:null});
  expect(observation.expectedRevision).toBeNull();
  expect((await domain.findMappedOperation(claim,{account:hint.event.account,kind:"REFUND",objectId:"re_fixture"})).kind).toBe("FOUND");
  expect((await domain.lookupOperation(claim,observation)).kind).toBe("FOUND");
  const scan=await stripe.listRefunds("pi_fixture",null,context.revision);
  if(scan.kind!=="OBSERVED"||scan.value.nextCursor!==null)throw new Error("Fixture scan incomplete");
  expect(await domain.applyRefundScan(claim,context,{complete:true,refunds:scan.value.items})).toBe("APPLIED");
  expect(await domain.recordProviderFailure(claim,context,{kind:"AMBIGUOUS",code:"TIMEOUT"})).toBe("APPLIED");
  expect(VerifiedEventHint.safeParse({...hint,refundId:"re_other"}).success).toBe(false);
  expect(OperationContext.safeParse({...context,paramsHash:null}).success).toBe(false);
 });
 it("pins SDK/API constants",()=>{expect(STRIPE_SDK_VERSION).toBe("23.4.0");expect(STRIPE_API_VERSION).toBe("2026-12-16.endive")});
});
describe("approval binding",()=>{
 it("matches independent hash vector and normalizes equivalent offsets",()=>{
  expect("sha256:"+hash(canonicalApproval(approvalTerms))).toBe(fingerprint);
  expect(canonicalApproval({...approvalTerms,expiresAt:"2026-12-20T15:30:00+05:30"})).toBe(canonicalApproval(approvalTerms));
  expect(ApprovalTerms.safeParse({...approvalTerms,expiresAt:"2026-12-20T10:00:00.123456Z"}).success).toBe(false);
 });
 it("changes the digest for every material term",()=>{
  for(const change of [{tenantId:ids.foreignTenant},{orderId:ids.competingOrder},{paymentId:ids.order},{refundId:ids.operation},{amountMinor:3001},{reason:"OTHER" as const},{note:"Different reason"},{requesterId:ids.finance},{policyVersion:2},{expiresAt:"2026-12-20T10:00:01Z"}])
   expect("sha256:"+hash(canonicalApproval({...approvalTerms,...change}))).not.toBe(fingerprint);
 });
});
describe("local dispatch check only — DB authorization remains W1",()=>{
 it("accepts an intact permit inside lease and safe retry horizon",()=>expect(canDispatch(validInput)).toBe(true));
 it("rejects mismatched lease, job, hash and mutation identity",()=>{
  expect(canDispatch({...validInput,leaseToken:ids.command})).toBe(false);
  expect(canDispatch({...validInput,jobId:ids.order})).toBe(false);
  expect(canDispatch({...validInput,computedParamsHash:hash(canonicalMutation({...refundMutation,intent:{...refundMutation.intent,amountMinor:3001}}))})).toBe(false);
  expect(DispatchGrant.safeParse({...grant,mutation:{...refundMutation,intent:{...refundMutation.intent,operationId:ids.order}}}).success).toBe(false);
 });
 it("rejects expired, paused, backward-clock and overextended permits",()=>{
  expect(canDispatch({...validInput,wallNowMs:deadline})).toBe(false);
  expect(canDispatch({...validInput,elapsedSinceAuthorizationStartMs:deadline-issued})).toBe(false);
  expect(canDispatch({...validInput,wallNowMs:issued-1})).toBe(false);
  expect(canDispatch({...validInput,grant:{...grant,permit:{...grant.permit,dispatchNotAfter:leaseUntil}}})).toBe(false);
  expect(dispatchWindow({nowMs:issued+SAFE_RETRY_MS,firstPossibleSubmitMs:issued,leaseUntilMs:issued+SAFE_RETRY_MS+120000,timeoutMs:10000})).toBeNull();
 });
});
describe("role-specific and tenant-specific UI fixtures",()=>{
 it("models distinct sessions, tenant switch and denial",()=>{
  expect(sessions.finance.tenants[0]?.roles).toEqual(["finance"]);
  expect(sessions.viewer.tenants[0]?.roles).toEqual(["viewer"]);
  expect(sessions.foreign.tenants[0]?.id).toBe(ids.foreignTenant);
  expect(sessions.switchable.tenants).toHaveLength(2);
  expect(accessErrors.foreign.error.code).toBe("NOT_FOUND");
  expect(pages.foreignOrders.items[0]?.id).toBe(foreignIds.order);
  expect(pages.orders.items.some(o=>o.id===foreignIds.order)).toBe(false);
  expect(pages.foreignActivity.items.every(a=>a.tenantId===ids.foreignTenant)).toBe(true);
 });
 it("does not expose checkout links, finance fingerprints or mutation capabilities to wrong role",()=>{
  expect(orderByRole.operator.awaiting?.payment?.checkoutUrl).not.toBeNull();
  expect(orderByRole.viewer.awaiting?.payment?.checkoutUrl).toBeNull();
  expect(orderByRole.finance.awaiting?.payment?.checkoutUrl).toBeNull();
  expect(Object.values(orderByRole.viewer.paid?.capabilities??{}).every(v=>v===false)).toBe(true);
  expect(orderByRole.finance.requested?.refunds[0]?.approvalFingerprint).toBe(fingerprint);
  expect(orderByRole.operator.requested?.refunds[0]?.approvalFingerprint).toBeNull();
  expect(approvalsByRole.selfApprover.eligibility.approve).toBe(false);
  expect(refundDetails.finance.eligibility.approve).toBe(true);
  expect(refundDetails.operator.eligibility.withdraw).toBe(true);
  expect(refundDetails.viewer.eligibility.withdraw).toBe(false);
 });
});
