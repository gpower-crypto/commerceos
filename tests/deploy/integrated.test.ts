import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createPool } from "../../packages/db/src/pool.js";
import { CommerceCommands } from "../../packages/db/src/commerce.js";
import { CommerceReads } from "../../packages/db/src/reads.js";
import { PgDurable } from "../../packages/db/src/durable.js";
import { createApp,testIdentity } from "../../apps/api/src/app.js";
import { Runner } from "../../apps/worker/src/runner.js";
import type { StripePort,CheckoutObservation,PaymentObservation,RefundObservation } from "../../packages/contracts/src/index.js";
import { ids } from "../fixtures/commerce.js";
import { OrderDetail,Receipt,Session,CheckoutObservation as Checkout,PaymentObservation as Payment,RefundObservation as Refund } from "../../packages/contracts/src/index.js";
const url=process.env.TEST_DATABASE_URL;
const account="sandbox-fixture",origin="http://127.0.0.1:4173",secret=randomUUID();
describe.skipIf(!url)("Integrated HTTP + PostgreSQL + worker (simulated provider, no external Stripe calls)",()=>{
 const schema="integrated_"+randomUUID().replaceAll("-","");
 const admin=createPool(url!),pool=createPool(url!,"-c search_path="+schema);
 const commands=new CommerceCommands(pool,{account,origin,paymentMethodConfiguration:"pmc_fixture_card_only"}),reads=new CommerceReads(pool),domain=new PgDurable(pool);
 let server:Server,base:string;
 let checkout:CheckoutObservation|null=null,payment:PaymentObservation|null=null;
 const refunds:RefundObservation[]=[];
 let refundCalls=0,loseRefundResponse=false;
 const simulator:StripePort={
  async createCheckout(i,p){checkout=Checkout.parse({account,livemode:false,observedAt:new Date().toISOString(),expectedRevision:p.expectedRevision,kind:"CHECKOUT",sessionId:"cs_test_integrated",paymentIntentId:null,operationId:i.operationId,amountMinor:i.quantity*i.unitPriceMinor,currency:"USD",status:"open",url:"https://checkout.stripe.com/c/pay/cs_test_integrated"});return {kind:"OBSERVED",value:checkout};},
  async expireCheckout(){return {kind:"AMBIGUOUS",code:"NOT_IN_THIS_SCENARIO"};},
  async retrieveCheckout(_id,rev){return checkout?{kind:"OBSERVED",value:{...checkout,expectedRevision:rev}}:{kind:"AMBIGUOUS",code:"NOT_FOUND"};},
  async retrievePayment(_id,rev){return payment?{kind:"OBSERVED",value:{...payment,expectedRevision:rev}}:{kind:"AMBIGUOUS",code:"NOT_FOUND"};},
  async createRefund(i,p){refundCalls++;const r=Refund.parse({account,livemode:false,observedAt:new Date().toISOString(),expectedRevision:p.expectedRevision,kind:"REFUND",refundId:"re_integrated_"+refundCalls,paymentIntentId:i.paymentIntentId,operationId:i.operationId,amountMinor:i.amountMinor,currency:"USD",status:"succeeded"});refunds.push(r);if(loseRefundResponse)return {kind:"AMBIGUOUS",code:"SIMULATED_RESPONSE_LOST"};return {kind:"OBSERVED",value:r};},
  async retrieveRefund(id,rev){const r=refunds.find(x=>x.refundId===id);return r?{kind:"OBSERVED",value:{...r,expectedRevision:rev}}:{kind:"AMBIGUOUS",code:"NOT_FOUND"};},
  async listRefunds(_id,_cursor,rev){return {kind:"OBSERVED",value:{items:refunds.map(r=>({...r,expectedRevision:rev})),nextCursor:null}};},
  async findCheckoutByIntent(i){return {kind:"OBSERVED",value:{items:checkout?[{...checkout,expectedRevision:i.revision}]:[],nextCursor:null}};}
 };
 const runner=new Runner(domain,simulator);
 const prefix="/api/v1/tenants/"+ids.tenant;
 const headers=(user:string)=>({"x-test-user":user,"x-test-secret":secret});
 const token=new Map<string,string>();
 async function request(user:string,path:string,method="GET",body?:unknown,key=randomUUID()){
  const r=await fetch(base+path,{method,headers:{...headers(user),...(method==="POST"?{"content-type":"application/json","origin":origin,"idempotency-key":key,"x-csrf-token":token.get(user)??""}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:r.status,body:await r.json()};
 }
 async function detail(user:string,id:string){const r=await request(user,prefix+"/orders/"+id);expect(r.status).toBe(200);return OrderDetail.parse(r.body);}
 async function drain(){for(let i=0;i<30;i++){if(!await runner.runOne())return;}throw Error("Worker did not drain");}
 beforeAll(async()=>{
  await admin.query("CREATE SCHEMA "+schema);
  for(const file of ["001_orders_stock.sql","002_payments_jobs.sql"])await pool.query(await readFile(new URL("../../packages/db/migrations/"+file,import.meta.url),"utf8"));
  await pool.query("INSERT INTO tenants VALUES($1,'Northstar'),($2,'Cedar')",[ids.tenant,ids.foreignTenant]);
  await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'test','alex','Alex'),($2,'test','sam','Sam'),($3,'test','viewer','Taylor'),($4,'test','jordan','Jordan')",[ids.operator,ids.finance,ids.viewer,ids.foreignUser]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator'),($1,$2,'finance'),($1,$3,'finance'),($1,$4,'viewer'),($5,$6,'operator')",[ids.tenant,ids.operator,ids.finance,ids.viewer,ids.foreignTenant,ids.foreignUser]);
  await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'BAG-01','Field bag',10000)",[ids.tenant,ids.sku]);
  await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,ids.sku]);
  process.env.COMMERCEOS_TEST_AUTH="1";
  const app=createApp({origin,identity:testIdentity(new Set([ids.operator,ids.finance,ids.viewer,ids.foreignUser]),secret),commands,reads,immediateCheckout:async jobId=>{await runner.runOne(jobId);}});
  server=app.listen(0,"127.0.0.1");await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
  const address=server.address();if(!address||typeof address==="string")throw Error("No port");base="http://127.0.0.1:"+address.port;
  for(const u of [ids.operator,ids.finance,ids.viewer,ids.foreignUser])token.set(u,Session.parse((await request(u,"/api/v1/session")).body).csrfToken);
 });
 afterAll(async()=>{if(server)await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await pool.end();await admin.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");await admin.end();delete process.env.COMMERCEOS_TEST_AUTH;});
 it("creates, reserves, checks out, confirms payment, independently approves and reconciles a lost refund response",async()=>{
  const created=await request(ids.operator,prefix+"/orders","POST",{skuId:ids.sku,quantity:1});expect(created.status).toBe(201);const orderId=Receipt.parse(created.body).resourceId;
  expect((await request(ids.foreignUser,prefix+"/orders/"+orderId)).status).toBe(404);
  expect((await request(ids.viewer,prefix+"/orders/"+orderId+"/reserve","POST",{})).status).toBe(403);
  expect((await request(ids.operator,prefix+"/orders/"+orderId+"/reserve","POST",{})).status).toBe(200);
  const checkoutRes=await request(ids.operator,prefix+"/orders/"+orderId+"/checkout","POST",{});expect(checkoutRes.status).toBe(202);
  const pending=await detail(ids.operator,orderId);expect(pending.payment?.status).toBe("AWAITING_PAYMENT");expect(pending.payment?.checkoutUrl).toContain("checkout.stripe.com");expect((await detail(ids.viewer,orderId)).payment?.checkoutUrl).toBeNull();
  expect(checkout).not.toBeNull();
  payment=Payment.parse({account,livemode:false,observedAt:new Date().toISOString(),expectedRevision:null,kind:"PAYMENT",paymentIntentId:"pi_integrated",operationId:checkout!.operationId,amountMinor:10000,amountReceivedMinor:10000,currency:"USD",status:"succeeded"});
  const hint={event:{schemaVersion:1 as const,provider:"stripe" as const,account,eventId:"evt_paid",eventType:"payment_intent.succeeded" as const,objectId:"pi_integrated",providerCreatedAt:new Date().toISOString(),receivedAt:new Date().toISOString(),livemode:false as const,status:"RECEIVED" as const},checkoutSessionId:null,paymentIntentId:"pi_integrated",refundId:null,operationHint:checkout!.operationId};
  const stored=await domain.ingestVerifiedEvent(hint);expect((await domain.ingestVerifiedEvent(hint)).jobId).toBe(stored.jobId);
  await drain();const paid=await detail(ids.operator,orderId);expect(paid.status).toBe("PAID");expect(paid.payment?.capturedMinor).toBe(10000);
  expect((await pool.query("SELECT on_hand,reserved,committed_lifetime FROM inventory")).rows).toEqual([{on_hand:"0",reserved:"0",committed_lifetime:"1"}]);
  const refund=await request(ids.operator,prefix+"/orders/"+orderId+"/refunds","POST",{amountMinor:3000,reason:"PRICING_CORRECTION",note:"Price adjustment"});expect(refund.status).toBe(201);const refundId=Receipt.parse(refund.body).resourceId;
  const finance=await detail(ids.finance,orderId),fingerprint=finance.refunds[0]!.approvalFingerprint;expect(fingerprint).not.toBeNull();expect((await detail(ids.operator,orderId)).refunds[0]?.approvalFingerprint).toBeNull();
  expect((await request(ids.operator,prefix+"/refunds/"+refundId+"/approve","POST",{fingerprint})).status).toBe(409);
  const approved=await request(ids.finance,prefix+"/refunds/"+refundId+"/approve","POST",{fingerprint});expect(approved.status).toBe(202);
  loseRefundResponse=true;await drain();expect(refundCalls).toBe(1);
  // Immediate read job may already recover; force all due read-only jobs to become runnable.
  await pool.query("UPDATE jobs SET next_run_at=clock_timestamp() WHERE state='QUEUED'");await drain();
  const final=await detail(ids.operator,orderId);expect(final.refunds[0]?.status).toBe("SUCCEEDED");expect(final.payment).toMatchObject({capturedMinor:10000,refundedMinor:3000,heldMinor:0,refundableMinor:7000,netPaidMinor:7000});
  expect(refundCalls).toBe(1);
  expect((await pool.query("SELECT on_hand,reserved,committed_lifetime FROM inventory")).rows).toEqual([{on_hand:"0",reserved:"0",committed_lifetime:"1"}]);
  expect((await request(ids.operator,prefix+"/orders/"+orderId+"/activity")).status).toBe(200);
 },30000);
});
