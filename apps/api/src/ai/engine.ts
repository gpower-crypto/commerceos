import {AI_POLICY_VERSION,AI_PROMPT_VERSION,AiDecision,ToolPlan,AiTrace} from "../../../../packages/contracts/src/ai.js";
import type {AiCase,AiSnapshot,AiResult,AiTrace as Trace,AiTool} from "../../../../packages/contracts/src/ai.js";
import type {ProposalModel,EvidenceContext} from "./model.js";
import {createHash} from "node:crypto";
export const policy={version:AI_POLICY_VERSION,currency:"USD" as const,rule:"Only a paid, confirmed, non-frozen payment with no in-flight refund is eligible. Exact operator-attested amount must be positive and no larger than current refundable balance. Independent finance approval required; no stock return."};
export const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Accepted={kind:"ACCEPTED";amountMinor:number;reason:NonNullable<AiCase["attestedReason"]>;evidence:{id:string;label:string;fact:string}[];trace:Trace};
type Abstained=Extract<AiResult,{kind:"ABSTAIN"}>;
export async function evaluateCase(model:ProposalModel,input:AiCase,snapshot:AiSnapshot):Promise<Accepted|Abstained>{
 const start=performance.now();let tools:AiTool[]=[],inputTokens=0,outputTokens=0;
 const trace=()=>AiTrace.parse({mode:model.mode,model:model.id,promptVersion:AI_PROMPT_VERSION,tools,latencyMs:Math.max(0,Math.round(performance.now()-start)),inputTokens,outputTokens});
 const abstain=(code:Abstained["code"]):Abstained=>({kind:"ABSTAIN",code,trace:trace()});
 // Hard gates before any model call; no model is asked to adjudicate authorization or money.
 if(input.attestedAmountMinor===null||input.attestedReason===null)return abstain("MISSING_EVIDENCE");
 if(!snapshot.eligible||input.attestedAmountMinor>snapshot.refundableMinor)return abstain("INELIGIBLE");
 const evidence=[
  {id:"order:"+digest([snapshot.orderId,snapshot.orderVersion,snapshot.paymentId,snapshot.paymentVersion]),label:"Current order and payment",fact:"Confirmed paid; available USD "+(snapshot.refundableMinor/100).toFixed(2)+"; order version "+snapshot.orderVersion},
  {id:"policy:refund-v1",label:"Refund policy v1",fact:policy.rule},
  {id:"case:"+digest([input.caseText,input.attestedAmountMinor,input.attestedReason]),label:"Operator-attested case evidence",fact:"Operator attested USD "+(input.attestedAmountMinor/100).toFixed(2)+"; "+input.attestedReason+". Not independently verified by the model."}
 ];
 try{
  const plan=await model.selectTools(input);inputTokens+=plan.inputTokens;outputTokens+=plan.outputTokens;
  const checked=ToolPlan.safeParse(plan.output);if(!checked.success)return abstain("INVALID_MODEL_OUTPUT");
  if(checked.data.tools.length===0)return abstain("MODEL_ABSTAINED");
  if(new Set(checked.data.tools).size!==2)return abstain("EVIDENCE_MISMATCH");
  // Only these named read functions exist; they return the server-resolved snapshot and fixed policy.
  const readTools={get_order:()=>snapshot,get_refund_policy:()=>policy};
  let order:AiSnapshot|undefined,refundPolicy:typeof policy|undefined;
  for(const name of checked.data.tools){if(name==="get_order")order=readTools.get_order();else refundPolicy=readTools.get_refund_policy();tools.push(name);}
  if(!order||!refundPolicy)return abstain("EVIDENCE_MISMATCH");
  const context:EvidenceContext={order,policy:refundPolicy,evidenceIds:evidence.map(e=>e.id)};
  const result=await model.decide(input,context);inputTokens+=result.inputTokens;outputTokens+=result.outputTokens;
  const parsed=AiDecision.safeParse(result.output);if(!parsed.success)return abstain("INVALID_MODEL_OUTPUT");
  const d=parsed.data;
  if(d.kind==="ABSTAIN")return abstain("MODEL_ABSTAINED");
  if(d.orderId!==snapshot.orderId||d.amountMinor!==input.attestedAmountMinor||d.reason!==input.attestedReason||d.currency!=="USD"||d.policyVersion!==AI_POLICY_VERSION||d.evidenceIds.length!==3||new Set(d.evidenceIds).size!==3||!evidence.every(e=>d.evidenceIds.includes(e.id)))return abstain("EVIDENCE_MISMATCH");
  return {kind:"ACCEPTED",amountMinor:input.attestedAmountMinor,reason:input.attestedReason,evidence,trace:trace()};
 }catch{return abstain("MODEL_UNAVAILABLE");}
}
