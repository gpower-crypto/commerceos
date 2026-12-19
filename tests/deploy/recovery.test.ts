import {afterAll,afterEach,beforeAll,describe,expect,it} from "vitest";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {createPool} from "../../packages/db/src/pool.js";
import {CommerceCommands} from "../../packages/db/src/commerce.js";
import {CommerceReads} from "../../packages/db/src/reads.js";
import {PgDurable} from "../../packages/db/src/durable.js";
import {operationalStatus} from "../../packages/db/src/ops.js";
import {reserveStock} from "../../packages/db/src/reserve.js";
import {Runner} from "../../apps/worker/src/runner.js";
import {TestProvider} from "../../apps/worker/src/test-provider.js";
import {sandboxStripe} from "../../apps/worker/src/stripe-provider.js";
import {ingestStripeWebhook} from "../../apps/worker/src/webhook.js";
import {STRIPE_API_VERSION} from "../../packages/contracts/src/index.js";
import type {ActorContext,OperationContext,ProviderObservation,VerifiedEventHint} from "../../packages/contracts/src/index.js";
import {ids} from "../fixtures/commerce.js";
const dbUrl=process.env.TEST_DATABASE_URL;
describe.skipIf(!dbUrl)("Deterministic failure and concurrency acceptance — real PostgreSQL, simulated provider",()=>{
 const schema="recovery_"+randomUUID().replaceAll("-","");
 const admin=createPool(dbUrl!),pool=createPool(dbUrl!,"-c search_path="+schema);
 const account="simulated-local",origin="http://127.0.0.1:4173";
 const commands=new CommerceCommands(pool,{account,origin,paymentMethodConfiguration:"pmc_fixture"}),reads=new CommerceReads(pool),domain=new PgDurable(pool);
 const operator:ActorContext={tenantId:ids.tenant,actorId:ids.operator,roles:["operator"],requestId:"recovery-test"},finance:ActorContext={...operator,actorId:ids.finance,roles:["finance"]};
 let provider:TestProvider,runner:Runner;
 beforeAll(async()=>{
  process.env.COMMERCEOS_TEST_AUTH="1";provider=new TestProvider(account,origin);runner=new Runner(domain,provider);
  await admin.query("CREATE SCHEMA "+schema);
  for(const f of ["001_orders_stock.sql","002_payments_jobs.sql","003_read_indexes.sql","004_audit_integrity.sql","005_membership_lock.sql"])await pool.query(await readFile(new URL("../../packages/db/migrations/"+f,import.meta.url),"utf8"));
  await pool.query("INSERT INTO tenants VALUES($1,'Northstar'),($2,'Cedar')",[ids.tenant,ids.foreignTenant]);
  await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'test','alex','Alex'),($2,'test','sam','Sam')",[ids.operator,ids.finance]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator'),($1,$3,'finance')",[ids.tenant,ids.operator,ids.finance]);
 });
 afterAll(async()=>{await pool.end();await admin.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");await admin.end();delete process.env.COMMERCEOS_TEST_AUTH;});
 afterEach(async()=>{
  const stocks=await pool.query("SELECT i.sku_id FROM inventory i LEFT JOIN LATERAL (SELECT COALESCE(sum(r.quantity) FILTER (WHERE r.status IN ('ACTIVE','CLOSING')),0) AS held,COALESCE(sum(r.quantity) FILTER (WHERE r.status='COMMITTED'),0) AS committed FROM reservations r WHERE r.tenant_id=i.tenant_id AND r.sku_id=i.sku_id) a ON true WHERE i.reserved<>a.held OR i.committed_lifetime<>a.committed OR i.reserved>i.on_hand OR i.reserved<0");
  expect(stocks.rows).toEqual([]);
  const money=await pool.query("SELECT p.id FROM payments p LEFT JOIN LATERAL (SELECT COALESCE(sum(r.amount_minor) FILTER (WHERE r.status IN ('REQUESTED','APPROVED','SUBMITTING','PENDING','UNKNOWN')),0) AS held,COALESCE(sum(r.amount_minor) FILTER (WHERE r.status='SUCCEEDED'),0) AS refunded FROM refunds r WHERE r.tenant_id=p.tenant_id AND r.payment_id=p.id) a ON true WHERE p.held_minor<>a.held OR p.refunded_minor<>a.refunded OR p.held_minor+p.refunded_minor>p.captured_minor");
  expect(money.rows).toEqual([]);
 });
 async function order(reserve=true){
  const sku=randomUUID();await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,$3,'Field kit',10000)",[ids.tenant,sku,"SKU-"+sku.slice(0,8)]);
  await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,sku]);
  const o=await commands.createOrder(operator,randomUUID(),{skuId:sku,quantity:1});if(reserve)await reserveStock(pool,operator,o.resourceId,randomUUID());return {id:o.resourceId,sku};
 }
 async function job(op:string,kind:string){const row=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE operation_id=$1 AND kind=$2",[op,kind])).rows[0];if(!row)throw Error("Missing job "+kind);return row.id;}
 async function reclaim(id:string){await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND state='LEASED'",[id]);}
 async function sweep(kind:string){await domain.scheduleSweeps();const j=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE kind=$1",[kind])).rows[0]!;await runner.runOne(j.id);}
 async function checkout(o:{id:string;sku:string}){const out=await commands.startCheckout(operator,o.id,randomUUID());await runner.runOne(out.jobId);const session=[...provider.checkouts.values()].find(v=>v.operationId===out.receipt.operationId)!;expect(session).toBeTruthy();return {...o,op:out.receipt.operationId!,session:session.sessionId};}
 async function event(v:ProviderObservation,type:VerifiedEventHint["event"]["eventType"],eventId="evt_"+randomUUID()){
  const objectId=v.kind==="PAYMENT"?v.paymentIntentId:v.kind==="CHECKOUT"?v.sessionId:v.refundId;
  const hint:VerifiedEventHint={event:{schemaVersion:1,provider:"stripe",account,eventId,eventType:type,objectId,providerCreatedAt:new Date().toISOString(),receivedAt:new Date().toISOString(),livemode:false,status:"RECEIVED"},checkoutSessionId:v.kind==="CHECKOUT"?v.sessionId:null,paymentIntentId:v.paymentIntentId,refundId:v.kind==="REFUND"?v.refundId:null,operationHint:v.operationId};
  const stored=await domain.ingestVerifiedEvent(hint);await runner.runOne(stored.jobId);return stored;
 }
 async function paid(){const o=await checkout(await order());const p=provider.pay(o.session);await event(p,"payment_intent.succeeded");expect((await reads.order(operator,o.id)).status).toBe("PAID");return {...o,pi:p.paymentIntentId};}
 async function refund(o:{id:string},amount=3000){const r=await commands.requestRefund(operator,o.id,randomUUID(),{amountMinor:amount,reason:"OTHER",note:"Acceptance scenario"});const view=await reads.refund(finance,r.resourceId);const a=await commands.decideRefund(finance,r.resourceId,randomUUID(),"approve",{fingerprint:view.approvalFingerprint});return {id:r.resourceId,op:a.operationId!,job:await job(a.operationId!,"REFUND_SUBMIT")};}
 async function stock(sku:string){return (await pool.query("SELECT on_hand,reserved,committed_lifetime,review_required FROM inventory WHERE tenant_id=$1 AND sku_id=$2",[ids.tenant,sku])).rows[0];}
 async function countActivity(id:string,type:string){return Number((await pool.query("SELECT count(*) AS n FROM activity WHERE tenant_id=$1 AND aggregate_id=$2 AND type=$3",[ids.tenant,id,type])).rows[0].n);}
 async function grant(j:string){const c=await domain.claim(j);expect(c).not.toBeNull();const w=await domain.loadClaim(c!);if(w.kind!=="OPERATION")throw Error("Missing operation");const g=await domain.authorizeDispatch(c!,w.context.operationId,w.context.paramsHash!,10000);expect(g).not.toBeNull();return {claim:c!,ctx:{...w.context,revision:g!.permit.expectedRevision,firstPossibleSubmitAt:g!.permit.firstPossibleSubmitAt} as OperationContext,grant:g!};}
 it("recovers an abandoned pre-I/O claim and an accepted-but-unapplied refund, fences stale workers",async()=>{
  const o=await paid(),r=await refund(o),before=provider.refundCalls;
  // Persist grant, abandon process at exact pre-I/O checkpoint; no mutation occurred.
  const a=await grant(r.job);await reclaim(r.job);await runner.runOne(r.job);
  expect(provider.refundCalls-before).toBe(1);expect(await domain.finish(a.claim,{kind:"DONE"})).toBe(false);
  expect((await reads.order(operator,o.id)).payment?.refundedMinor).toBe(3000);
  const r2=await refund(o,1000),b=await grant(r2.job);if(b.grant.mutation.kind!=="REFUND_SUBMIT")throw Error("Wrong intent");
  const accepted=await provider.createRefund(b.grant.mutation.intent,b.grant.permit);if(accepted.kind!=="OBSERVED")throw Error("Provider not accepted");
  // Simulated abrupt worker loss: no application of response, no finish. Lease expires.
  expect((await reads.order(operator,o.id)).payment?.heldMinor).toBe(1000);await reclaim(r2.job);
  await runner.runOne(r2.job);
  expect(provider.refundCalls-before).toBe(2);expect(await domain.applyObservation(b.claim,b.ctx,accepted.value)).toBe("STALE_LEASE");
  expect((await reads.order(operator,o.id)).payment).toMatchObject({refundedMinor:4000,heldMinor:0,refundableMinor:6000});
  expect(await countActivity(r2.id,"REFUND_SUCCEEDED")).toBe(1);
  // Crash after local apply but before finish: terminal job reclaim must not submit again.
  const r3=await refund(o,1000),c=await grant(r3.job);if(c.grant.mutation.kind!=="REFUND_SUBMIT")throw Error("Wrong intent");
  const observed=await provider.createRefund(c.grant.mutation.intent,c.grant.permit);if(observed.kind!=="OBSERVED")throw Error("No observation");
  expect(await domain.applyObservation(c.claim,c.ctx,observed.value)).toBe("APPLIED");
  await reclaim(r3.job);await runner.runOne(r3.job);expect(provider.refundCalls-before).toBe(3);expect(await countActivity(r3.id,"REFUND_SUCCEEDED")).toBe(1);
 });
 it("releases expired pre-checkout holds once and lets payment win during closing",async()=>{
  const first=await order();await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[first.id]);
  await sweep("HOLD_SWEEP");await sweep("HOLD_SWEEP");
  expect((await reads.order(operator,first.id)).status).toBe("EXPIRED");expect(await stock(first.sku)).toMatchObject({on_hand:"1",reserved:"0",committed_lifetime:"0"});expect(await countActivity(first.id,"STOCK_RELEASED")).toBe(1);
  const o=await checkout(await order());await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[o.id]);await sweep("HOLD_SWEEP");
  expect((await reads.order(operator,o.id)).reservation?.status).toBe("CLOSING");expect(await stock(o.sku)).toMatchObject({reserved:"1",on_hand:"1"});
  const p=provider.pay(o.session),expiry=(await pool.query<{id:string}>("SELECT j.id FROM jobs j JOIN operations op ON op.tenant_id=j.tenant_id AND op.id=j.operation_id JOIN payments p ON p.tenant_id=op.tenant_id AND p.id=op.payment_id WHERE p.order_id=$1 AND j.kind='CHECKOUT_EXPIRE'",[o.id])).rows[0]!;
  await Promise.all([event(p,"payment_intent.succeeded"),runner.runOne(expiry.id)]);
  // Re-read through canonical inbox even if competing revision forced retry.
  await event(p,"payment_intent.succeeded");expect((await reads.order(operator,o.id)).status).toBe("PAID");
  expect(await stock(o.sku)).toMatchObject({on_hand:"0",reserved:"0",committed_lifetime:"1"});
  expect(await countActivity(o.id,"PAYMENT_CONFIRMED")).toBe(1);
  const duplicateId="evt_duplicate_"+randomUUID(),x=await event(p,"payment_intent.succeeded",duplicateId),y=await event(p,"payment_intent.succeeded",duplicateId);expect(x.jobId).toBe(y.jobId);
  await event(p,"payment_intent.processing");expect(await countActivity(o.id,"PAYMENT_CONFIRMED")).toBe(1);
 });
 it("releases only on canonical no-pay and freezes late contradictory payment without overselling",async()=>{
  const o=await checkout(await order());await commands.cancel(operator,o.id,randomUUID());
  const expiry=(await pool.query<{id:string}>("SELECT j.id FROM jobs j JOIN operations op ON op.tenant_id=j.tenant_id AND op.id=j.operation_id JOIN payments p ON p.tenant_id=op.tenant_id AND p.id=op.payment_id WHERE p.order_id=$1 AND j.kind='CHECKOUT_EXPIRE'",[o.id])).rows[0]!;
  await runner.runOne(expiry.id);expect((await reads.order(operator,o.id)).status).toBe("CANCELED");
  expect(await stock(o.sku)).toMatchObject({on_hand:"1",reserved:"0",committed_lifetime:"0"});
  const p=provider.pay(o.session,true);await event(p,"payment_intent.succeeded");
  expect((await reads.order(operator,o.id)).payment?.reviewRequired).toBe(true);expect(await stock(o.sku)).toMatchObject({on_hand:"1",reserved:"0",review_required:true});
  const later=await commands.createOrder(operator,randomUUID(),{skuId:o.sku,quantity:1});await expect(reserveStock(pool,operator,later.resourceId,randomUUID())).rejects.toMatchObject({code:"INVENTORY_REVIEW_REQUIRED"});
 });
 it("handles pending refund success and failure, rejects contradictory and unrelated canonical refunds",async()=>{
  const o=await paid();provider.nextRefundStatus="pending";const r=await refund(o);await runner.runOne(r.job);expect((await reads.order(operator,o.id)).payment?.heldMinor).toBe(3000);
  const pr=[...provider.refunds.values()].find(v=>v.operationId===r.op)!;pr.status="succeeded";await event(pr,"refund.updated");
  expect((await reads.order(operator,o.id)).payment).toMatchObject({heldMinor:0,refundedMinor:3000});
  const r2=await refund(o,2000);await runner.runOne(r2.job);const pr2=[...provider.refunds.values()].find(v=>v.operationId===r2.op)!;pr2.status="failed";await event(pr2,"refund.failed");await event(pr2,"refund.failed");
  expect((await reads.order(operator,o.id)).payment).toMatchObject({heldMinor:0,refundedMinor:3000});expect(await countActivity(r2.id,"REFUND_FAILED")).toBe(1);
  pr.status="failed";await event(pr,"refund.failed");expect((await reads.order(operator,o.id)).payment).toMatchObject({reviewRequired:true,refundedMinor:3000});
  const separate=await paid(),external={...pr,refundId:"re_external_"+randomUUID(),paymentIntentId:separate.pi,operationId:null,status:"succeeded" as const};
  provider.refunds.set(external.refundId,external);await event(external,"refund.created");
  expect((await reads.order(operator,separate.id)).payment).toMatchObject({reviewRequired:true,refundedMinor:0});provider.nextRefundStatus="succeeded";
 });
 it("expires approvals and rejects immutable/audit/FK rewrites",async()=>{
  const o=await paid(),r=await commands.requestRefund(operator,o.id,randomUUID(),{amountMinor:1000,reason:"OTHER",note:"Expire me"});
  await pool.query("UPDATE refunds SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[r.resourceId]);
  await sweep("APPROVAL_SWEEP");await sweep("APPROVAL_SWEEP");expect((await reads.refund(finance,r.resourceId)).status).toBe("EXPIRED");expect((await reads.order(operator,o.id)).payment?.heldMinor).toBe(0);
  expect(await countActivity(r.resourceId,"REFUND_EXPIRED")).toBe(1);
  await expect(pool.query("UPDATE activity SET summary='tampered' WHERE aggregate_id=$1",[o.id])).rejects.toMatchObject({code:"42501"});
  await expect(pool.query("DELETE FROM activity WHERE aggregate_id=$1",[o.id])).rejects.toMatchObject({code:"42501"});
  await expect(pool.query("UPDATE operations SET provider_key='changed' WHERE id=$1",[o.op])).rejects.toThrow("immutable operation");
  await expect(pool.query("INSERT INTO orders(tenant_id,id,number,sku_id,quantity,unit_price_minor) VALUES($1,$2,'FOREIGN',$3,1,10000)",[ids.foreignTenant,randomUUID(),o.sku])).rejects.toMatchObject({code:"23503"});
 });
 it("serializes 25 competing refund holds, approval races and two approved operations",async()=>{
  for(let round=0;round<25;round++){
   const o=await paid(),body={amountMinor:6000,reason:"OTHER",note:"Capacity race "+round};
   const barrier=await pool.connect();let pending:Promise<PromiseSettledResult<Awaited<ReturnType<typeof commands.requestRefund>>>[]>|undefined;
   try{
    await barrier.query("BEGIN");await barrier.query("SELECT id FROM orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[ids.tenant,o.id]);
    pending=Promise.allSettled([commands.requestRefund(operator,o.id,randomUUID(),body),commands.requestRefund(operator,o.id,randomUUID(),body)]);
    let waiting=0;
    for(let i=0;i<100;i++){
     await barrier.query("SELECT pg_stat_clear_snapshot()");
     waiting=Number((await barrier.query("SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT * FROM orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE%'")).rows[0].n);
     if(waiting>=2)break;await new Promise(r=>setTimeout(r,10));
    }
    expect(waiting).toBeGreaterThanOrEqual(2);
   }finally{await barrier.query("ROLLBACK");barrier.release();}
   const results=await pending!,success=results.filter(r=>r.status==="fulfilled");
   expect(success).toHaveLength(1);expect(results.find(r=>r.status==="rejected")?.reason).toMatchObject({code:"REFUND_LIMIT"});
   const d=await reads.order(operator,o.id);expect(d.payment).toMatchObject({heldMinor:6000,refundedMinor:0,refundableMinor:4000});expect(d.refunds).toHaveLength(1);
  }
  const o=await paid(),body={amountMinor:3000,reason:"OTHER",note:"Serialized approved operations"},key=randomUUID();
  const a=await commands.requestRefund(operator,o.id,key,body);expect(await commands.requestRefund(operator,o.id,key,body)).toEqual(a);
  await expect(commands.requestRefund(operator,o.id,key,{...body,amountMinor:2000})).rejects.toMatchObject({code:"IDEMPOTENCY_MISMATCH"});
  const b=await commands.requestRefund(operator,o.id,randomUUID(),body);
  const f=(await reads.refund(finance,a.resourceId)).approvalFingerprint;
  const approvals=await Promise.allSettled([commands.decideRefund(finance,a.resourceId,randomUUID(),"approve",{fingerprint:f}),commands.decideRefund(finance,a.resourceId,randomUUID(),"approve",{fingerprint:f})]);
  expect(approvals.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  const ap=approvals.find(r=>r.status==="fulfilled")!;if(ap.status!=="fulfilled")throw Error("No approval");
  const bp=await commands.decideRefund(finance,b.resourceId,randomUUID(),"approve",{fingerprint:(await reads.refund(finance,b.resourceId)).approvalFingerprint});
  const j1=await job(ap.value.operationId!,"REFUND_SUBMIT"),j2=await job(bp.operationId!,"REFUND_SUBMIT");
  const g=await grant(j1),other=await domain.claim(j2);expect(other).not.toBeNull();
  const w=await domain.loadClaim(other!);if(w.kind!=="OPERATION")throw Error("No context");
  expect(await domain.authorizeDispatch(other!,w.context.operationId,w.context.paramsHash!,10000)).toBeNull();
  expect((await reads.order(operator,o.id)).payment?.heldMinor).toBe(6000);
  if(g.grant.mutation.kind!=="REFUND_SUBMIT")throw Error("Wrong mutation");
  const observed=await provider.createRefund(g.grant.mutation.intent,g.grant.permit);if(observed.kind!=="OBSERVED")throw Error("No observation");
  expect(await domain.applyObservation(g.claim,g.ctx,observed.value)).toBe("APPLIED");await domain.finish(g.claim,{kind:"DONE"});
  await domain.finish(other!,{kind:"RETRY",code:"SERIALIZED",nextRunAt:new Date().toISOString()});await runner.runOne(j2);
  expect((await reads.order(operator,o.id)).payment).toMatchObject({heldMinor:0,refundedMinor:6000,refundableMinor:4000});
 },90000);
 it("verifies signed raw events, deduplicates canonical success and quarantines mismatches",async()=>{
  const o=await checkout(await order()),p=provider.pay(o.session),stripe=sandboxStripe("sk_test_fixture"),secret="whsec_fixture";
  const fixture={id:"evt_signed_"+randomUUID(),object:"event",type:"payment_intent.succeeded",api_version:STRIPE_API_VERSION,created:Math.floor(Date.now()/1000),livemode:false,data:{object:{id:p.paymentIntentId,metadata:{operationId:p.operationId}}}};
  const signed=(event:unknown,timestamp?:number)=>{const raw=Buffer.from(JSON.stringify(event));return {raw,signature:stripe.webhooks.generateTestHeaderString({payload:raw.toString(),secret,...(timestamp?{timestamp}:{})})};};
  const base={stripe,secret,account,inbox:domain},x=signed(fixture);
  expect(await ingestStripeWebhook({...base,...x,signature:"invalid"})).toEqual({status:400});
  expect(await ingestStripeWebhook({...base,...x,raw:Buffer.from(x.raw.toString()+" ")})).toEqual({status:400});
  expect(await ingestStripeWebhook({...base,...signed(fixture,Math.floor(Date.now()/1000)-600)})).toEqual({status:400});
  expect(await ingestStripeWebhook({...base,...signed({...fixture,livemode:true})})).toEqual({status:400});
  expect(await ingestStripeWebhook({...base,...signed({...fixture,type:"customer.created"})})).toEqual({status:200});
  expect(await ingestStripeWebhook({...base,...x,inbox:{async ingestVerifiedEvent(){throw Error("Simulated DB outage");}}})).toEqual({status:503});
  expect(await ingestStripeWebhook({...base,...x})).toEqual({status:200});expect(await ingestStripeWebhook({...base,...x})).toEqual({status:200});
  const q=await pool.query<{id:string}>("SELECT j.id FROM jobs j JOIN webhook_inbox w ON w.id=j.target_id WHERE w.event_id=$1",[fixture.id]);expect(q.rowCount).toBe(1);await runner.runOne(q.rows[0]!.id);
  expect((await reads.order(operator,o.id)).status).toBe("PAID");expect(await countActivity(o.id,"PAYMENT_CONFIRMED")).toBe(1);
  const mismatch=await checkout(await order()),wrong=provider.pay(mismatch.session);wrong.amountMinor=9999;wrong.amountReceivedMinor=9999;
  const bad=await event(wrong,"payment_intent.succeeded");expect((await reads.order(operator,mismatch.id)).payment).toMatchObject({reviewRequired:true,capturedMinor:0});
  expect((await pool.query("SELECT status FROM webhook_inbox WHERE id=$1",[bad.inboxId])).rows[0].status).toBe("QUARANTINED");
  const poison={...p,paymentIntentId:"pi_missing_"+randomUUID(),operationId:null};const lost=await event(poison,"payment_intent.succeeded");
  await pool.query("UPDATE jobs SET attempt=9,next_run_at=clock_timestamp() WHERE id=$1",[lost.jobId]);await runner.runOne(lost.jobId);
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1",[lost.jobId])).rows[0].state).toBe("QUARANTINED");
 });
 it("retains aged uncertainty, reports lag, and settles a later matching refund without mutation",async()=>{
  const o=await paid(),r=await refund(o,1000),before=provider.refundCalls;
  await pool.query("UPDATE operations SET first_possible_submit_at=clock_timestamp()-interval '21 hours',state='UNKNOWN' WHERE id=$1",[r.op]);
  await pool.query("UPDATE refunds SET status='UNKNOWN' WHERE id=$1",[r.id]);
  await pool.query("UPDATE payments SET active_refund_id=$1 WHERE order_id=$2",[r.id,o.id]);
  await pool.query("UPDATE jobs SET next_run_at=clock_timestamp()-interval '6 minutes' WHERE id=$1",[r.job]);
  const health=await operationalStatus(pool);expect(health.alerts).toContain("AGED_UNCERTAINTY");expect(health.alerts).toContain("WORKER_LAG");
  await runner.runOne(r.job);expect(provider.refundCalls).toBe(before);expect((await reads.order(operator,o.id)).payment?.heldMinor).toBe(1000);
  const id="re_late_"+randomUUID();provider.refunds.set(id,{kind:"REFUND",account,livemode:false,expectedRevision:null,observedAt:new Date().toISOString(),refundId:id,paymentIntentId:o.pi,operationId:r.op,amountMinor:1000,currency:"USD",status:"succeeded"});
  await pool.query("UPDATE jobs SET next_run_at=clock_timestamp() WHERE id=$1",[r.job]);await runner.runOne(r.job);
  expect(provider.refundCalls).toBe(before);expect((await reads.order(operator,o.id)).payment).toMatchObject({heldMinor:0,refundedMinor:1000});
  expect(await countActivity(r.id,"REFUND_SUCCEEDED")).toBe(1);
 });
 it("keeps stock held when Checkout creation may have been sent and closes only on canonical evidence",async()=>{
  const o=await order(),out=await commands.startCheckout(operator,o.id,randomUUID()),g=await grant(out.jobId);
  const before=provider.mutationCalls;await reclaim(out.jobId);
  await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE order_id=$1",[o.id]);await sweep("HOLD_SWEEP");
  await runner.runOne(out.jobId);expect(provider.mutationCalls).toBe(before);
  expect((await reads.order(operator,o.id)).reservation?.status).toBe("CLOSING");expect(await stock(o.sku)).toMatchObject({on_hand:"1",reserved:"1"});
  const sid="cs_test_delayed_"+randomUUID();
  provider.checkouts.set(sid,{kind:"CHECKOUT",account,livemode:false,expectedRevision:null,observedAt:new Date().toISOString(),sessionId:sid,paymentIntentId:null,operationId:g.ctx.operationId,amountMinor:10000,currency:"USD",status:"open",url:origin+"/simulated"});
  const p=provider.pay(sid);await event(p,"payment_intent.succeeded");expect((await reads.order(operator,o.id)).status).toBe("PAID");
  expect(await stock(o.sku)).toMatchObject({on_hand:"0",reserved:"0",committed_lifetime:"1"});
 });
 it("releases canceled refund holds only after canonical result and allows last-unit reuse after cancellation",async()=>{
  const o=await paid();provider.nextRefundStatus="requires_action";const r=await refund(o,1000);await runner.runOne(r.job);
  expect((await reads.order(operator,o.id)).payment?.heldMinor).toBe(1000);
  const v=[...provider.refunds.values()].find(x=>x.operationId===r.op)!;v.status="canceled";await event(v,"refund.updated");await event(v,"refund.updated");
  expect((await reads.order(operator,o.id)).payment).toMatchObject({heldMinor:0,refundedMinor:0});expect(await countActivity(r.id,"REFUND_CANCELED")).toBe(1);
  provider.nextRefundStatus="succeeded";
  const first=await order(),second=await commands.createOrder(operator,randomUUID(),{skuId:first.sku,quantity:1});
  await expect(reserveStock(pool,operator,second.resourceId,randomUUID())).rejects.toMatchObject({code:"STOCK_CONFLICT"});
  const key=randomUUID(),cancel=await commands.cancel(operator,first.id,key);expect(await commands.cancel(operator,first.id,key)).toEqual(cancel);
  expect(await stock(first.sku)).toMatchObject({on_hand:"1",reserved:"0"});
  await reserveStock(pool,operator,second.resourceId,randomUUID());expect(await stock(first.sku)).toMatchObject({reserved:"1"});
  expect(await countActivity(first.id,"STOCK_RELEASED")).toBe(1);
 });
});
