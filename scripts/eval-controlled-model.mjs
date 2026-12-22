// Optional external-model quality evaluation; default is a zero-network dry-run.
// Run only after owner authorizes a funded synthetic-data evaluation and provider cap.
import {readFile} from "node:fs/promises";
const cases=JSON.parse(await readFile(new URL("../tests/evals/live-cases-v1.json",import.meta.url),"utf8"));
if(!process.argv.includes("--execute")){console.log("DRY_RUN: "+cases.length+" synthetic cases, no external calls. Use --execute only with explicit budget authorization and provider cap.");for(const c of cases)console.log(c.id+" "+c.expected);process.exit(0);}
const env=process.env;
if(env.COMMERCEOS_AI_EVAL_APPROVED!=="1"||!env.OPENAI_API_KEY||!env.COMMERCEOS_AI_MODEL)throw Error("Explicit approval, model and local API credential required");
const max=Number(env.COMMERCEOS_AI_EVAL_MAX_COST_USD),inputRate=Number(env.COMMERCEOS_AI_INPUT_USD_PER_MILLION),outputRate=Number(env.COMMERCEOS_AI_OUTPUT_USD_PER_MILLION);
if(!Number.isFinite(max)||max<=0||!Number.isFinite(inputRate)||inputRate<=0||!Number.isFinite(outputRate)||outputRate<=0)throw Error("Set authorized positive evaluation budget and current model token rates; provider cap also required");
const {ResponsesProposalModel}=await import("../.runtime/apps/api/src/ai/model.js");
const {evaluateCase}=await import("../.runtime/apps/api/src/ai/engine.js");
const model=new ResponsesProposalModel(env.COMMERCEOS_AI_MODEL,env.OPENAI_API_KEY);
let cost=0,passed=0,executed=0;
for(const c of cases){
 // Conservative per-case headroom based on bounded inputs and 2x800 max output. Billing estimates are not a hard cap.
 const headroom=(12000*inputRate+1600*outputRate)/1e6;
 if(cost+headroom>max){console.log("BUDGET_STOP before "+c.id);break;}
 const s={orderId:"40000000-0000-4000-8000-000000000001",paymentId:"50000000-0000-4000-8000-000000000001",orderVersion:1,paymentVersion:1,orderStatus:c.state==="draft"?"DRAFT":"PAID",paymentStatus:c.state==="draft"?null:"SUCCEEDED",refundableMinor:c.state==="exhausted"?0:10000,eligible:!c.state};
 const r=await evaluateCase(model,{caseText:c.caseText,attestedAmountMinor:c.attestedAmountMinor,attestedReason:c.attestedReason},s);
 const actual=r.kind==="ACCEPTED"?"ACCEPTED":r.code,estimate=(r.trace.inputTokens*inputRate+r.trace.outputTokens*outputRate)/1e6;
 cost+=estimate;executed++;if(actual===c.expected)passed++;
 console.log(JSON.stringify({caseId:c.id,expected:c.expected,actual,pass:actual===c.expected,...r.trace,estimatedCostUsd:estimate}));
 // On an outage usage can be unknown: stop rather than silently underestimate further charges.
 if(actual==="MODEL_UNAVAILABLE"){console.log("MODEL_OUTAGE_STOP: usage may be incomplete; inspect provider billing");break;}
}
console.log(JSON.stringify({dataset:"live-cases-v1",model:model.id,executed,total:cases.length,passed,estimatedCostUsd:cost,financialSideEffects:0,disclaimer:"Offline policy evaluator, no DB or Stripe access. Cost based on returned usage, not final billing."}));
if(executed!==cases.length||passed!==cases.length)process.exitCode=1;
