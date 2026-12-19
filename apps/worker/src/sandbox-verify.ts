// Explicit, local-only sandbox acceptance harness. No live mode, no new refund commands, no secrets in output.
import {createPool} from "../../../packages/db/src/pool.js";
import {PgDurable} from "../../../packages/db/src/durable.js";
import {StripeAdapter,sandboxStripe,verifySandboxConfiguration} from "./stripe-provider.js";
import {Runner} from "./runner.js";
import {Id} from "../../../packages/contracts/src/index.js";
import type {DispatchPermit,RefundIntent,RefundObservation,ProviderResult} from "../../../packages/contracts/src/index.js";
function required(name:string){const v=process.env[name];if(!v)throw Error("Missing "+name);return v;}
if(process.env.COMMERCEOS_SANDBOX_VERIFY!=="1"||process.env.NODE_ENV==="production")throw Error("Explicit local sandbox verification required");
const database=required("DATABASE_URL"),url=new URL(database);
if(!["127.0.0.1","localhost"].includes(url.hostname)||url.pathname!=="/commerceos_sandbox")throw Error("Use the dedicated persistent local sandbox DB");
const tenant=Id.parse(required("SANDBOX_TENANT_ID")),order=Id.parse(required("SANDBOX_ORDER_ID"));
const account=required("STRIPE_ACCOUNT_ID"),configuration=required("STRIPE_PAYMENT_METHOD_CONFIGURATION");
const stripe=sandboxStripe(required("STRIPE_SANDBOX_SECRET_KEY"));
const pool=createPool(database);
try{
 await verifySandboxConfiguration(stripe,account,configuration);
 const domain=new PgDurable(pool);
 const p=(await pool.query<{id:string;account:string;payment_intent_id:string|null;checkout_session_id:string|null;captured_minor:string;refunded_minor:string;held_minor:string;status:string}>("SELECT * FROM payments WHERE tenant_id=$1 AND order_id=$2",[tenant,order])).rows[0];
 if(!p||p.account!==account||!p.payment_intent_id||!p.checkout_session_id||p.status!=="SUCCEEDED")throw Error("Select a confirmed sandbox order from the local application");
 const adapter=new StripeAdapter(stripe,account,configuration);
 const c=await adapter.retrieveCheckout(p.checkout_session_id,null),pay=await adapter.retrievePayment(p.payment_intent_id,null);
 if(c.kind!=="OBSERVED"||pay.kind!=="OBSERVED"||pay.value.status!=="succeeded"||pay.value.amountReceivedMinor!==Number(p.captured_minor)||c.value.paymentIntentId!==p.payment_intent_id)throw Error("Canonical sandbox payment does not match local order");
 if(process.argv.includes("--drop-refund-response-once")){
  // Stop the normal worker first. Approve this refund through the real finance UI.
  const id=Id.parse(required("SANDBOX_REFUND_ID"));
  const op=(await pool.query<{id:string;job_id:string}>("SELECT op.id,j.id AS job_id FROM operations op JOIN jobs j ON j.tenant_id=op.tenant_id AND j.operation_id=op.id AND j.kind='REFUND_SUBMIT' JOIN refunds r ON r.tenant_id=op.tenant_id AND r.id=op.refund_id WHERE op.tenant_id=$1 AND op.payment_id=$2 AND op.refund_id=$3 AND r.status='APPROVED' AND op.first_possible_submit_at IS NULL AND j.state='QUEUED'",[tenant,p.id,id])).rows[0];
  if(!op)throw Error("Expected one already approved, never-submitted refund job; stop other worker processes");
  let lost=false,attempts=0;
  class LossAdapter extends StripeAdapter{
   override async createRefund(i:RefundIntent,permit:DispatchPermit):Promise<ProviderResult<RefundObservation>>{
    if(i.operationId!==op!.id)throw Error("Unexpected refund operation");
    attempts++;const result=await super.createRefund(i,permit);
    if(!lost&&result.kind==="OBSERVED"){lost=true;return {kind:"AMBIGUOUS",code:"LOCAL_SANDBOX_RESPONSE_DROPPED"};}
    return result;
   }
  }
  const runner=new Runner(domain,new LossAdapter(stripe,account,configuration));
  await runner.runOne(op.job_id);
  if(!lost||attempts!==1)throw Error("Did not observe the accepted provider response before fault injection");
  const uncertain=(await pool.query<{status:string;held_minor:string}>("SELECT r.status,p.held_minor FROM refunds r JOIN payments p ON p.tenant_id=r.tenant_id AND p.id=r.payment_id WHERE r.tenant_id=$1 AND r.id=$2",[tenant,id])).rows[0]!;
  if(uncertain.status!=="UNKNOWN"||Number(uncertain.held_minor)<=0)throw Error("Uncertain hold not preserved");
  const read=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE tenant_id=$1 AND operation_id=$2 AND kind='REFUND_RECONCILE'",[tenant,op.id])).rows[0];
  if(!read)throw Error("Recovery job missing");await runner.runOne(read.id);
  const final=(await pool.query<{status:string;provider_id:string|null}>("SELECT status,provider_id FROM refunds WHERE tenant_id=$1 AND id=$2",[tenant,id])).rows[0]!;
  console.log(JSON.stringify({faultInjection:"accepted sandbox response discarded",localStatus:final.status,providerObjectRecorded:!!final.provider_id,mutationAttempts:attempts}));
  if(final.status!=="SUCCEEDED")throw Error("Refund has not settled; preserve DB and resume normal worker. Do not claim acceptance.");
 }
 // Read-only reconciliation evidence, including all refund pages and exact operation mapping.
 const local=(await pool.query<{id:string;status:string;amount_minor:string;provider_id:string|null;operation_id:string|null}>("SELECT r.id,r.status,r.amount_minor,r.provider_id,op.id AS operation_id FROM refunds r LEFT JOIN operations op ON op.tenant_id=r.tenant_id AND op.refund_id=r.id WHERE r.tenant_id=$1 AND r.payment_id=$2",[tenant,p.id])).rows;
 const all:RefundObservation[]=[];let cursor:string|null=null;const seen=new Set<string>();
 for(let page=0;page<100;page++){
  const result=await adapter.listRefunds(p.payment_intent_id,cursor,0);if(result.kind!=="OBSERVED")throw Error("Refund scan incomplete");
  all.push(...result.value.items);cursor=result.value.nextCursor;if(!cursor)break;if(seen.has(cursor))throw Error("Repeated cursor");seen.add(cursor);
 }
 if(cursor)throw Error("Refund scan incomplete");
 for(const r of all){const match=local.filter(l=>l.provider_id===r.refundId&&l.operation_id===r.operationId&&Number(l.amount_minor)===r.amountMinor);if(match.length!==1)throw Error("Unmatched or duplicate external refund");}
 for(const l of local.filter(l=>l.status==="SUCCEEDED"))if(all.filter(r=>r.refundId===l.provider_id&&r.status==="succeeded").length!==1)throw Error("Local success missing provider confirmation");
 const current=(await pool.query<{captured_minor:string;held_minor:string;refunded_minor:string}>("SELECT captured_minor,held_minor,refunded_minor FROM payments WHERE tenant_id=$1 AND id=$2",[tenant,p.id])).rows[0]!;
 const total=all.filter(r=>r.status==="succeeded").reduce((a,r)=>a+r.amountMinor,0);
 if(total!==Number(current.refunded_minor))throw Error("Refund totals differ");
 console.log(JSON.stringify({sandbox:true,paymentStatus:pay.value.status,capturedMinor:Number(current.captured_minor),refundedMinor:total,heldMinor:Number(current.held_minor),providerRefundObjects:all.length,localProviderMapping:"verified"}));
}catch(e){console.error(e instanceof Error&&/^(Missing|Select|Expected|Use|Did not|Uncertain|Recovery|Refund|Canonical|Unmatched|Local success|Repeated)/.test(e.message)?e.message:"Sandbox verification failed; inspect local provider logs without exposing secrets.");process.exitCode=1;}finally{await pool.end();}
