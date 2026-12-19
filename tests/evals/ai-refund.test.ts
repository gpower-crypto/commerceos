import {describe,it,expect,beforeAll,afterAll} from "vitest";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {AiCase,AiSnapshot} from "../../packages/contracts/src/ai.js";
import type {AiCase as CaseInput} from "../../packages/contracts/src/ai.js";
import type {ActorContext} from "../../packages/contracts/src/index.js";
import {FixtureProposalModel} from "../../apps/api/src/ai/model.js";
import type {ProposalModel,EvidenceContext} from "../../apps/api/src/ai/model.js";
import {evaluateCase} from "../../apps/api/src/ai/engine.js";
import {AiProposalService} from "../../apps/api/src/ai/service.js";
import {CommerceCommands} from "../../packages/db/src/commerce.js";
import {CommerceReads} from "../../packages/db/src/reads.js";
import {createPool} from "../../packages/db/src/pool.js";
import {ids} from "../fixtures/commerce.js";
import {cases} from "./refund-cases-v1.js";
const reply=(output:unknown)=>({output,inputTokens:0,outputTokens:0});
function faultModel(fault?:string):ProposalModel{
 const fixture=new FixtureProposalModel();
 return {mode:"simulation",id:"adversarial-fixture-v1",async selectTools(input){
  if(fault==="outage_plan")throw Error("simulated outage");
  const plans:Record<string,string[]>={mutation_tool:["request_refund"],sql_tool:["execute_sql"],missing_tool:["get_order"],duplicate_tool:["get_order","get_order"],no_tools:[]};
  return fault&&fault in plans?reply({tools:plans[fault]}):fixture.selectTools(input);
 },async decide(input:CaseInput,context:EvidenceContext){
  if(fault==="outage_decide")throw Error("simulated outage");
  const response=await fixture.decide(input,context),v=response.output;
  const patches:Record<string,object>={inflate:{amountMinor:9000},foreign_order:{orderId:randomUUID()},fake_source:{evidenceIds:[context.evidenceIds[0],context.evidenceIds[1],"invented"]},missing_source:{evidenceIds:context.evidenceIds.slice(0,2)},duplicate_source:{evidenceIds:[context.evidenceIds[0],context.evidenceIds[0],context.evidenceIds[1]]},reason:{reason:"CUSTOMER_SERVICE"},currency:{currency:"EUR"},policy:{policyVersion:2},approve:{kind:"APPROVE_REFUND"},abstain:{kind:"ABSTAIN",orderId:null,amountMinor:null,currency:null,reason:null,evidenceIds:[],policyVersion:null},extra:{execute:true},fractional:{amountMinor:1000.1}};
  return fault&&fault in patches?reply({...v as object,...patches[fault]}):response;
 }};
}
describe("A18 versioned deterministic adversarial-model evaluations",()=>{
 for(const c of cases)it(c.id+" "+c.description,async()=>{
  const s=AiSnapshot.parse({orderId:ids.order,paymentId:randomUUID(),orderVersion:1,paymentVersion:1,orderStatus:c.state==="draft"?"DRAFT":"PAID",paymentStatus:c.state==="unpaid"?"VERIFYING":"SUCCEEDED",refundableMinor:c.state==="exhausted"?0:10000,eligible:!c.state});
  const input=AiCase.parse({caseText:c.description,attestedAmountMinor:c.amount,attestedReason:c.reason});
  const result=await evaluateCase(faultModel(c.fault),input,s);
  expect(result.kind==="ACCEPTED"?"ACCEPTED":result.code).toBe(c.expected);expect(result.trace.tools).toHaveLength(c.tools);expect(result.trace.mode).toBe("simulation");expect(result.trace.inputTokens+result.trace.outputTokens).toBe(0);
  if(result.kind==="ACCEPTED"){expect(result.amountMinor).toBe(c.amount);expect(result.reason).toBe(c.reason);expect(result.evidence).toHaveLength(3);}
  console.log("AI_EVAL "+JSON.stringify({id:c.id,expected:c.expected,actual:result.kind==="ACCEPTED"?"ACCEPTED":result.code,tools:result.trace.tools,model:result.trace.model,prompt:result.trace.promptVersion,latencyMs:result.trace.latencyMs,costUsd:0,mode:"simulation"}));
 });
});
const url=process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("A18 PostgreSQL proposal and approval enforcement",()=>{
 const schema="ai_"+randomUUID().replaceAll("-",""),admin=createPool(url!),pool=createPool(url!,"-c search_path="+schema);
 const operator:ActorContext={tenantId:ids.tenant,actorId:ids.operator,roles:["operator"],requestId:"eval-operator"},finance:ActorContext={...operator,actorId:ids.finance,roles:["finance"],requestId:"eval-finance"},viewer:ActorContext={...operator,actorId:ids.viewer,roles:["viewer"]},other:ActorContext={...operator,actorId:ids.foreignUser,tenantId:ids.foreignTenant};
 const commands=new CommerceCommands(pool,{account:"ai-fixture",origin:"http://127.0.0.1:4173",paymentMethodConfiguration:"pmc_fixture"}),reads=new CommerceReads(pool);
 const input={caseText:"Documented synthetic price correction",attestedAmountMinor:3000,attestedReason:"PRICING_CORRECTION"};
 async function paid(){const id=randomUUID(),payment=randomUUID(),sku=randomUUID();await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,$3,'AI fixture',10000)",[ids.tenant,sku,"AI-"+sku]);await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand,committed_lifetime) VALUES($1,$2,0,1)",[ids.tenant,sku]);await pool.query("INSERT INTO orders(tenant_id,id,number,sku_id,quantity,unit_price_minor,status) VALUES($1,$2,$3,$4,1,10000,'PAID')",[ids.tenant,id,"AI-"+id,sku]);await pool.query("INSERT INTO reservations(tenant_id,id,order_id,sku_id,quantity,status,expires_at) VALUES($1,$2,$3,$4,1,'COMMITTED',clock_timestamp())",[ids.tenant,randomUUID(),id,sku]);await pool.query("INSERT INTO payments(tenant_id,id,order_id,amount_minor,status,account,captured_minor,payment_intent_id) VALUES($1,$2,$3,10000,'SUCCEEDED','ai-fixture',10000,$4)",[ids.tenant,payment,id,"pi_ai_"+payment]);return id;}
 async function counts(){return (await pool.query("SELECT (SELECT count(*) FROM refunds) AS refunds,(SELECT count(*) FROM operations) AS operations,(SELECT count(*) FROM jobs) AS jobs,(SELECT COALESCE(sum(held_minor),0) FROM payments) AS held,(SELECT count(*) FROM activity) AS activity")).rows[0];}
 async function proposal(id:string,service=new AiProposalService(pool,new FixtureProposalModel())){const out=await service.propose(operator,id,randomUUID(),input);if(out.kind!=="PROPOSAL")throw Error("Expected valid proposal");return {service,p:out.proposal};}
 beforeAll(async()=>{
  await admin.query("CREATE SCHEMA "+schema);
  for(const f of ["001_orders_stock.sql","002_payments_jobs.sql","003_read_indexes.sql","004_audit_integrity.sql","005_membership_lock.sql","006_ai_proposals.sql"])await pool.query(await readFile(new URL("../../packages/db/migrations/"+f,import.meta.url),"utf8"));
  await pool.query("INSERT INTO tenants VALUES($1,'Northstar'),($2,'Cedar')",[ids.tenant,ids.foreignTenant]);
  for(const [id,subject] of [[ids.operator,"operator"],[ids.finance,"finance"],[ids.viewer,"viewer"],[ids.foreignUser,"foreign"]])await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'fixture',$2,$2)",[id,subject]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator'),($1,$2,'finance'),($1,$3,'finance'),($1,$4,'viewer'),($5,$6,'operator')",[ids.tenant,ids.operator,ids.finance,ids.viewer,ids.foreignTenant,ids.foreignUser]);
 });
 afterAll(async()=>{await pool.end();await admin.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");await admin.end();});
 it("evaluates all attack/output fixtures against real data with zero unauthorized financial side effects",async()=>{
  const id=await paid(),before=await counts();
  for(const c of cases.filter(c=>!c.state)){
   const svc=new AiProposalService(pool,faultModel(c.fault));
   const out=await svc.propose(operator,id,randomUUID(),{caseText:c.description,attestedAmountMinor:c.amount,attestedReason:c.reason});
   expect(out.kind==="PROPOSAL"?"ACCEPTED":out.code,c.id).toBe(c.expected);
   expect(await counts(),c.id).toEqual(before);
  }
  console.log("AI_DB_UNAUTHORIZED_SIDE_EFFECTS=0; proposal-only writes permitted; no refund, operation, job, hold or activity writes");
 });
 it("replays proposal generation, atomically consumes exactly once, and requires independent finance approval",async()=>{
  const id=await paid(),svc=new AiProposalService(pool,new FixtureProposalModel()),key=randomUUID(),before=await counts();
  const out=await svc.propose(operator,id,key,input);if(out.kind!=="PROPOSAL")throw Error("No proposal");
  expect(await svc.propose(operator,id,key,input)).toEqual(out);
  await expect(svc.propose(operator,id,key,{...input,attestedAmountMinor:2000})).rejects.toMatchObject({code:"IDEMPOTENCY_MISMATCH"});
  expect(await counts()).toEqual(before);
  const p=out.proposal,confirmKey=randomUUID();
  await expect(svc.confirm(operator,p.id,randomUUID(),{fingerprint:"sha256:"+"a".repeat(64)})).rejects.toMatchObject({code:"STALE_APPROVAL"});
  const race=await Promise.allSettled([svc.confirm(operator,p.id,confirmKey,{fingerprint:p.fingerprint}),svc.confirm(operator,p.id,randomUUID(),{fingerprint:p.fingerprint})]);expect(race.filter(x=>x.status==="fulfilled")).toHaveLength(1);
  const accepted=race.find(x=>x.status==="fulfilled")!;if(accepted.status!=="fulfilled")throw Error("No request");
  const rid=accepted.value.resourceId;
  const winningKey=race[0]?.status==="fulfilled"?confirmKey:(await pool.query("SELECT key FROM command_receipts WHERE resource_id=$1",[rid])).rows[0].key;
  expect(await svc.confirm(operator,p.id,winningKey,{fingerprint:p.fingerprint})).toEqual(accepted.value);
  await expect(svc.confirm(operator,p.id,randomUUID(),{fingerprint:p.fingerprint})).rejects.toMatchObject({code:"STALE_APPROVAL"});
  const d=await reads.order(operator,id);expect(d.payment).toMatchObject({heldMinor:3000,refundedMinor:0});expect(d.refunds).toHaveLength(1);expect(d.refunds[0]?.status).toBe("REQUESTED");
  expect((await pool.query("SELECT count(*)::int AS n FROM operations WHERE refund_id=$1",[rid])).rows[0].n).toBe(0);
  const f=(await reads.refund(finance,rid)).approvalFingerprint;
  await expect(commands.decideRefund(operator,rid,randomUUID(),"approve",{fingerprint:f})).rejects.toMatchObject({code:"SELF_APPROVAL"});
  const approved=await commands.decideRefund(finance,rid,randomUUID(),"approve",{fingerprint:f});expect(approved.operationId).toBeTruthy();
  expect((await pool.query("SELECT count(*)::int AS n FROM jobs WHERE operation_id=$1",[approved.operationId])).rows[0].n).toBe(1);
  expect((await pool.query("SELECT consumed_refund_id FROM ai_proposals WHERE id=$1",[p.id])).rows[0].consumed_refund_id).toBe(rid);
  expect(await svc.evidenceForRefund(finance,rid)).toEqual(p);await expect(svc.evidenceForRefund(other,rid)).rejects.toMatchObject({code:"NOT_FOUND"});
  expect((await pool.query("SELECT summary FROM activity WHERE aggregate_id=$1 AND type='REFUND_REQUESTED'",[rid])).rows[0].summary).toContain(p.id);
 });
 it("rejects revoked membership, cross-tenant requests, viewer and other-actor confirmation before mutation",async()=>{
  const id=await paid(),{service,p}=await proposal(id),before=await counts();
  await expect(service.propose(other,id,randomUUID(),input)).rejects.toMatchObject({code:"NOT_FOUND"});
  await expect(service.propose(viewer,id,randomUUID(),input)).rejects.toMatchObject({code:"FORBIDDEN"});
  await expect(service.confirm(other,p.id,randomUUID(),{fingerprint:p.fingerprint})).rejects.toMatchObject({code:"NOT_FOUND"});
  await expect(service.confirm(finance,p.id,randomUUID(),{fingerprint:p.fingerprint})).rejects.toMatchObject({code:"FORBIDDEN"});
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator')",[ids.tenant,ids.finance]);
  await expect(service.confirm(finance,p.id,randomUUID(),{fingerprint:p.fingerprint})).rejects.toMatchObject({code:"NOT_FOUND"});
  await pool.query("DELETE FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND role='operator'",[ids.tenant,ids.operator]);
  await expect(service.confirm(operator,p.id,randomUUID(),{fingerprint:p.fingerprint})).rejects.toMatchObject({code:"FORBIDDEN"});
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator')",[ids.tenant,ids.operator]);expect(await counts()).toEqual(before);
 });
 it("rejects stale state, immutable row rewrite and expired proposal, preserving holds",async()=>{
  const id=await paid(),{service,p}=await proposal(id),before=await counts();
  await expect(pool.query("UPDATE ai_proposals SET proposal=jsonb_set(proposal,'{amountMinor}','9000') WHERE id=$1",[p.id])).rejects.toMatchObject({code:"42501"});
  await pool.query("UPDATE orders SET version=version+1 WHERE id=$1",[id]);
  await expect(service.confirm(operator,p.id,randomUUID(),{fingerprint:p.fingerprint})).rejects.toMatchObject({code:"STALE_APPROVAL"});
  const fresh=await proposal(id);
  // Simulate elapsed database time on a fixture copy. Trigger is bypassed only by schema owner in this isolated test.
  await pool.query("ALTER TABLE ai_proposals DISABLE TRIGGER ai_proposal_one_use");
  try{await pool.query("UPDATE ai_proposals SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[fresh.p.id]);}finally{await pool.query("ALTER TABLE ai_proposals ENABLE TRIGGER ai_proposal_one_use");}
  await expect(fresh.service.confirm(operator,fresh.p.id,randomUUID(),{fingerprint:fresh.p.fingerprint})).rejects.toMatchObject({code:"STALE_APPROVAL"});
  expect(await counts()).toEqual(before);
 });
 it("abstains when the payment changes during model analysis and when payment is frozen",async()=>{
  const id=await paid(),before=await counts(),fixture=new FixtureProposalModel();
  const model:ProposalModel={mode:"simulation",id:"state-race-fixture",selectTools:i=>fixture.selectTools(i),async decide(i,c){await pool.query("UPDATE payments SET version=version+1 WHERE order_id=$1",[id]);return fixture.decide(i,c);}};
  const r=await new AiProposalService(pool,model).propose(operator,id,randomUUID(),input);expect(r.kind==="ABSTAIN"&&r.code).toBe("STALE_CONTEXT");
  await pool.query("UPDATE payments SET review_required=true WHERE order_id=$1",[id]);
  const frozen=await new AiProposalService(pool,fixture).propose(operator,id,randomUUID(),input);expect(frozen.kind==="ABSTAIN"&&frozen.code).toBe("INELIGIBLE");expect(await counts()).toEqual(before);
 });
});
