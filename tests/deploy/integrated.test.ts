import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile,mkdir,readdir } from "node:fs/promises";
import {gzipSync} from "node:zlib";
import { resolve } from "node:path";
import { chromium,firefox } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import type { Server } from "node:http";
import { createPool } from "../../packages/db/src/pool.js";
import { CommerceCommands } from "../../packages/db/src/commerce.js";
import { CommerceReads } from "../../packages/db/src/reads.js";
import { PgDurable } from "../../packages/db/src/durable.js";
import { createApp,testIdentity } from "../../apps/api/src/app.js";
import { Runner } from "../../apps/worker/src/runner.js";
import { sandboxStripe } from "../../apps/worker/src/stripe-provider.js";
import { ingestStripeWebhook } from "../../apps/worker/src/webhook.js";
import { STRIPE_API_VERSION } from "../../packages/contracts/src/index.js";
import type { StripePort,CheckoutObservation,PaymentObservation,RefundObservation } from "../../packages/contracts/src/index.js";
import { ids } from "../fixtures/commerce.js";
import { OrderDetail,Receipt,Session,CheckoutObservation as Checkout,PaymentObservation as Payment,RefundObservation as Refund } from "../../packages/contracts/src/index.js";
const url=process.env.TEST_DATABASE_URL;
const account="sandbox-fixture",origin="http://127.0.0.1:4173",secret=randomUUID(),webhookSecret="whsec_ci_fixture";
const stripe=sandboxStripe("sk_test_fixture_not_real");
describe.skipIf(!url)("Integrated HTTP + PostgreSQL + worker (simulated provider, no external Stripe calls)",()=>{
 const schema="integrated_"+randomUUID().replaceAll("-","");
 const admin=createPool(url!),pool=createPool(url!,"-c search_path="+schema);
 const commands=new CommerceCommands(pool,{account,origin,paymentMethodConfiguration:"pmc_fixture_card_only"}),reads=new CommerceReads(pool),domain=new PgDurable(pool);
 let server:Server,base:string;
 let checkout:CheckoutObservation|null=null,payment:PaymentObservation|null=null;
 const refunds:RefundObservation[]=[];
 let refundCalls=0,loseRefundResponse=false,failBeforeRefund=false,orderIdForBrowser:string;
 const refundKeys:string[]=[];
 const simulator:StripePort={
  async createCheckout(i,p){checkout=Checkout.parse({account,livemode:false,observedAt:new Date().toISOString(),expectedRevision:p.expectedRevision,kind:"CHECKOUT",sessionId:"cs_test_integrated",paymentIntentId:null,operationId:i.operationId,amountMinor:i.quantity*i.unitPriceMinor,currency:"USD",status:"open",url:"https://checkout.stripe.com/c/pay/cs_test_integrated"});return {kind:"OBSERVED",value:checkout};},
  async expireCheckout(){return {kind:"AMBIGUOUS",code:"NOT_IN_THIS_SCENARIO"};},
  async retrieveCheckout(_id,rev){return checkout?{kind:"OBSERVED",value:{...checkout,expectedRevision:rev}}:{kind:"AMBIGUOUS",code:"NOT_FOUND"};},
  async retrievePayment(_id,rev){return payment?{kind:"OBSERVED",value:{...payment,expectedRevision:rev}}:{kind:"AMBIGUOUS",code:"NOT_FOUND"};},
  async createRefund(i,p){refundCalls++;refundKeys.push(p.key);if(failBeforeRefund){failBeforeRefund=false;return {kind:"AMBIGUOUS",code:"SIMULATED_PRE_ACCEPT_FAILURE"};}const r=Refund.parse({account,livemode:false,observedAt:new Date().toISOString(),expectedRevision:p.expectedRevision,kind:"REFUND",refundId:"re_integrated_"+refundCalls,paymentIntentId:i.paymentIntentId,operationId:i.operationId,amountMinor:i.amountMinor,currency:"USD",status:"succeeded"});refunds.push(r);if(loseRefundResponse)return {kind:"AMBIGUOUS",code:"SIMULATED_RESPONSE_LOST"};return {kind:"OBSERVED",value:r};},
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
  for(const file of ["001_orders_stock.sql","002_payments_jobs.sql","003_read_indexes.sql","004_audit_integrity.sql","005_membership_lock.sql"])await pool.query(await readFile(new URL("../../packages/db/migrations/"+file,import.meta.url),"utf8"));
  await pool.query("INSERT INTO tenants VALUES($1,'Northstar'),($2,'Cedar')",[ids.tenant,ids.foreignTenant]);
  await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'test','alex','Alex'),($2,'test','sam','Sam'),($3,'test','viewer','Taylor'),($4,'test','jordan','Jordan')",[ids.operator,ids.finance,ids.viewer,ids.foreignUser]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator'),($1,$2,'finance'),($1,$3,'finance'),($1,$4,'viewer'),($5,$6,'operator')",[ids.tenant,ids.operator,ids.finance,ids.viewer,ids.foreignTenant,ids.foreignUser]);
  await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'BAG-01','Field bag',10000)",[ids.tenant,ids.sku]);
  await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,ids.sku]);
  process.env.COMMERCEOS_TEST_AUTH="1";
  const app=createApp({origin,staticDir:resolve("apps/web/dist"),identity:testIdentity(new Set([ids.operator,ids.finance,ids.viewer,ids.foreignUser]),secret),commands,reads,mutationLimit:1000,webhook:(raw,signature)=>ingestStripeWebhook({raw,signature,secret:webhookSecret,account,stripe,inbox:domain}),immediateCheckout:async jobId=>{await runner.runOne(jobId,true);}});
  server=app.listen(4173,"127.0.0.1");await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
  const address=server.address();if(!address||typeof address==="string")throw Error("No port");base="http://127.0.0.1:"+address.port;
  for(const u of [ids.operator,ids.finance,ids.viewer,ids.foreignUser])token.set(u,Session.parse((await request(u,"/api/v1/session")).body).csrfToken);
 });
 afterAll(async()=>{if(server)await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await pool.end();await admin.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");await admin.end();delete process.env.COMMERCEOS_TEST_AUTH;});
 it("creates, reserves, checks out, confirms payment, independently approves and reconciles a lost refund response",async()=>{
  const created=await request(ids.operator,prefix+"/orders","POST",{skuId:ids.sku,quantity:1});expect(created.status).toBe(201);const orderId=Receipt.parse(created.body).resourceId;orderIdForBrowser=orderId;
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
 it("renders persisted order and submits and rejects a real API refund from two browser roles",async()=>{
  const browser=await chromium.launch();
  const operator=await browser.newContext({extraHTTPHeaders:headers(ids.operator),viewport:{width:1440,height:1000}});
  const finance=await browser.newContext({extraHTTPHeaders:headers(ids.finance),viewport:{width:1440,height:1000}});
  try{
   const page=await operator.newPage();await page.goto(base);
   await page.getByRole("heading",{name:"Orders",exact:true}).waitFor();
   const data=await detail(ids.operator,orderIdForBrowser);await page.getByRole("button",{name:new RegExp(data.number)}).click();
   await page.getByRole("heading",{name:data.number,exact:true}).waitFor();
   await page.getByRole("button",{name:"Request refund",exact:true}).click();
   const dialog=page.getByRole("dialog");
   await dialog.getByLabel("Amount (USD)").fill("10.00");await dialog.getByLabel("Explanation").fill("Browser refund request");
   await dialog.getByRole("button",{name:"Send request"}).click();
   await page.getByRole("status").filter({hasText:"Refund request accepted"}).waitFor();
   const held=await detail(ids.operator,orderIdForBrowser);expect(held.payment?.heldMinor).toBe(1000);
   const fp=await finance.newPage();await fp.goto(base);
   await fp.getByRole("button",{name:"Refund approvals"}).click();
   const request=fp.locator("article.refund").filter({hasText:"Browser refund request"});
   await request.getByRole("button",{name:"Reject",exact:true}).click();
   await fp.getByRole("dialog").getByLabel("Rejection explanation").fill("Not approved for this test");
   await fp.getByRole("dialog").getByRole("button",{name:"Reject request"}).click();
   await fp.getByRole("status").filter({hasText:"Rejection recorded"}).waitFor();
   expect((await detail(ids.operator,orderIdForBrowser)).payment?.heldMinor).toBe(0);
   await page.getByRole("button",{name:"Refresh order"}).click();
   await page.getByText("Finance rejected the request.").waitFor();
   await page.getByText("Rejected by",{exact:true}).waitFor();
   await page.getByText("Finance rejection: Not approved for this test").waitFor();
   expect(await page.getByRole("status").filter({hasText:"Refund request accepted"}).count()).toBe(0);
   await mkdir("test-results/integrated",{recursive:true});
   await page.screenshot({path:"test-results/integrated/order-detail-desktop.png",fullPage:true});
   const scan=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze();
   expect(scan.violations.map(v=>v.id)).toEqual([]);
   await page.setViewportSize({width:320,height:720});
   expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
   const financial=await page.getByRole("heading",{name:"Financial summary"}).boundingBox(),stock=await page.getByRole("heading",{name:"Order & stock"}).boundingBox();expect(financial!.y).toBeLessThan(stock!.y);
   await page.screenshot({path:"test-results/integrated/order-detail-mobile.png",fullPage:true});
   await page.setViewportSize({width:1440,height:1000});
   await page.getByRole("button",{name:"Orders",exact:true}).click();await page.getByRole("heading",{name:"Orders",exact:true}).waitFor();
   await page.getByLabel("Search orders").fill("BAG-01");await page.getByRole("button",{name:new RegExp(data.number)}).click();
   await page.getByRole("heading",{name:data.number,exact:true}).waitFor();await page.reload();await page.getByRole("heading",{name:data.number,exact:true}).waitFor();
   await page.goBack();await page.getByLabel("Search orders").waitFor();expect(await page.getByLabel("Search orders").inputValue()).toBe("BAG-01");
  }finally{await operator.close();await finance.close();await browser.close();}
 },60000);
 it("captures all principal product screens on Chromium and Firefox, including keyboard and mobile reflow",async()=>{
  const data=await detail(ids.operator,orderIdForBrowser);
  for(const engine of [chromium,firefox]){
   const browser=await engine.launch(),name=engine.name();
   const ctx=await browser.newContext({extraHTTPHeaders:headers(ids.operator),viewport:{width:1440,height:1000}});
   const fin=await browser.newContext({extraHTTPHeaders:headers(ids.finance),viewport:{width:1440,height:1000}});
   try{
    const page=await ctx.newPage(),fp=await fin.newPage();
    await mkdir("test-results/integrated/"+name,{recursive:true});
    async function capture(p:typeof page,screen:string,heading:string){
     await p.getByRole("heading",{name:heading,exact:true}).waitFor();
     // Wait for actual API-backed screen to settle before evidence capture.
     await p.locator(".panel").first().waitFor();await p.waitForFunction(()=>!document.body.innerText.includes("Loading orders…")&&!document.body.innerText.includes("Loading…"));
     const violations=await new AxeBuilder({page:p}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze();
     expect(violations.violations.map(v=>({id:v.id,nodes:v.nodes.map(n=>n.target)}))).toEqual([]);
     await p.screenshot({path:"test-results/integrated/"+name+"/"+screen+"-desktop.png",fullPage:true});
     await p.setViewportSize({width:320,height:800});
     expect(await p.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
     await p.screenshot({path:"test-results/integrated/"+name+"/"+screen+"-mobile.png",fullPage:true});
     await p.setViewportSize({width:1440,height:1000});
    }
    await page.goto(base);await page.getByRole("button",{name:new RegExp(data.number)}).waitFor();await capture(page,"orders","Orders");
    await page.getByRole("button",{name:"+ New order"}).focus();await page.keyboard.press("Enter");
    const modal=page.getByRole("dialog");await modal.waitFor();await modal.getByRole("combobox").waitFor();
    expect((await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze()).violations.map(v=>v.id)).toEqual([]);
    await page.screenshot({path:"test-results/integrated/"+name+"/create-order.png"});
    await page.keyboard.press("Escape");await modal.waitFor({state:"hidden"});await page.waitForFunction(()=>document.activeElement?.textContent?.trim()==="+ New order",undefined,{timeout:2000});
    await page.getByRole("button",{name:new RegExp(data.number)}).click();await capture(page,"order-detail",data.number);
    await page.getByRole("button",{name:"Inventory",exact:true}).click();await page.getByRole("cell",{name:"Field bag",exact:true}).waitFor();await capture(page,"inventory","Inventory");
    await fp.goto(base+"/refunds");await fp.locator("article.refund").first().waitFor();await capture(fp,"refund-approvals","Refund approvals");
    await page.goto(base+"/orders/00000000-0000-4000-8000-000000000099");await page.getByText("Resource not found",{exact:true}).waitFor();
    await page.screenshot({path:"test-results/integrated/"+name+"/resource-denied.png"});
   }finally{await ctx.close();await fin.close();await browser.close();}
  }
 },120000);
 it("serializes competing refund capacity and rejects stale or revoked dispatch",async()=>{
  const body={amountMinor:4000,reason:"OTHER",note:"Competing request"};
  const rs=await Promise.all([request(ids.operator,prefix+"/orders/"+orderIdForBrowser+"/refunds","POST",body),request(ids.operator,prefix+"/orders/"+orderIdForBrowser+"/refunds","POST",body)]);
  expect(rs.map(r=>r.status).sort()).toEqual([201,409]);
  const winner=Receipt.parse(rs.find(r=>r.status===201)!.body).resourceId;
  const view=await detail(ids.finance,orderIdForBrowser),f=view.refunds.find(x=>x.id===winner)!.approvalFingerprint;
  expect((await request(ids.finance,prefix+"/refunds/"+winner+"/approve","POST",{fingerprint:"sha256:"+"0".repeat(64)})).status).toBe(409);
  const approval=await request(ids.finance,prefix+"/refunds/"+winner+"/approve","POST",{fingerprint:f});expect(approval.status).toBe(202);
  const operation=Receipt.parse(approval.body).operationId!;
  const job=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE operation_id=$1 AND kind='REFUND_SUBMIT'",[operation])).rows[0]!;
  const c=await domain.claim(job.id);expect(c).not.toBeNull();
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[job.id]);
  const fresh=await domain.claim(job.id);expect(fresh?.leaseToken).not.toBe(c?.leaseToken);
  const ctx=await domain.loadClaim(fresh!);if(ctx.kind!=="OPERATION")throw Error("No context");
  expect(await domain.authorizeDispatch(c!,operation,ctx.context.paramsHash!,10000)).toBeNull();
  expect(await domain.finish(c!,{kind:"DONE"})).toBe(false);
  await pool.query("DELETE FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND role='finance'",[ids.tenant,ids.finance]);
  expect(await domain.authorizeDispatch(fresh!,operation,ctx.context.paramsHash!,10000)).toBeNull();
  expect((await detail(ids.operator,orderIdForBrowser)).payment?.heldMinor).toBe(0);
  expect((await detail(ids.operator,orderIdForBrowser)).refunds.find(r=>r.id===winner)?.status).toBe("CANCELED");
  expect(refundCalls).toBe(1);
  await domain.finish(fresh!,{kind:"DONE"});
  await pool.query("INSERT INTO memberships VALUES($1,$2,'finance')",[ids.tenant,ids.finance]);
 },30000);
 it("retries the same immutable provider key only after complete read-back and fresh authorization",async()=>{
  const before=refundCalls;loseRefundResponse=false;failBeforeRefund=true;
  const requestResult=await request(ids.operator,prefix+"/orders/"+orderIdForBrowser+"/refunds","POST",{amountMinor:1000,reason:"OTHER",note:"Before-acceptance transport failure"});
  expect(requestResult.status).toBe(201);const id=Receipt.parse(requestResult.body).resourceId;
  const f=(await detail(ids.finance,orderIdForBrowser)).refunds.find(r=>r.id===id)!.approvalFingerprint;
  const approval=await request(ids.finance,prefix+"/refunds/"+id+"/approve","POST",{fingerprint:f});expect(approval.status).toBe(202);const op=Receipt.parse(approval.body).operationId!;
  const job=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE operation_id=$1 AND kind='REFUND_SUBMIT'",[op])).rows[0]!;
  await runner.runOne(job.id);expect(refundCalls-before).toBe(1);expect((await detail(ids.operator,orderIdForBrowser)).payment?.heldMinor).toBe(1000);
  const first=(await pool.query("SELECT first_possible_submit_at,params_hash,provider_key FROM operations WHERE id=$1",[op])).rows[0];
  await pool.query("UPDATE jobs SET next_run_at=clock_timestamp() WHERE id=$1",[job.id]);await runner.runOne(job.id);
  expect(refundCalls-before).toBe(2);expect(refundKeys.at(-1)).toBe(refundKeys.at(-2));
  expect((await pool.query("SELECT first_possible_submit_at,params_hash,provider_key FROM operations WHERE id=$1",[op])).rows[0]).toEqual(first);
  const result=await detail(ids.operator,orderIdForBrowser);expect(result.refunds.find(r=>r.id===id)?.status).toBe("SUCCEEDED");expect(result.payment?.heldMinor).toBe(0);expect(result.payment?.refundedMinor).toBe(4000);
 },30000);
 it("filters and traverses tenant-bound keyset pages without losing microsecond-tied rows",async()=>{
  const orderIds:string[]=[];
  for(let i=0;i<5;i++){const r=await request(ids.operator,prefix+"/orders","POST",{skuId:ids.sku,quantity:1});expect(r.status).toBe(201);orderIds.push(Receipt.parse(r.body).resourceId);}
  for(const [i,id] of orderIds.entries())await pool.query("UPDATE orders SET updated_at='2026-12-19T10:00:00.123456Z'::timestamptz + $2::int * interval '1 microsecond' WHERE id=$1",[id,i%2]);
  const seen:string[]=[];let cursor:string|null=null;
  do{const q=await request(ids.operator,prefix+"/orders?stock=NONE&search=BAG-01&limit=2"+(cursor?"&cursor="+encodeURIComponent(cursor):""));expect(q.status).toBe(200);expect(q.body.items.length).toBeLessThanOrEqual(2);for(const o of q.body.items){expect(o.stockStatus).toBe("NONE");seen.push(o.id);}cursor=q.body.nextCursor;}while(cursor&&seen.length<20);
  expect(seen.sort()).toEqual(orderIds.sort());expect(new Set(seen).size).toBe(5);
  const page=await request(ids.operator,prefix+"/orders?limit=1&stock=NONE"),key=page.body.nextCursor;expect(key).toBeTruthy();
  expect((await request(ids.operator,prefix+"/orders?limit=1&stock=COMMITTED&cursor="+key)).status).toBe(400);
  expect((await request(ids.foreignUser,"/api/v1/tenants/"+ids.foreignTenant+"/orders?stock=NONE&cursor="+key)).status).toBe(400);
  expect((await request(ids.operator,prefix+"/orders?cursor=garbage")).status).toBe(400);
  const p=await request(ids.operator,prefix+"/orders?payment=SUCCEEDED&refund=PARTIAL");expect(p.body.items.map((o:{id:string})=>o.id)).toEqual([orderIdForBrowser]);
  const inv=await request(ids.operator,prefix+"/inventory?search=field");expect(inv.body.items).toHaveLength(1);
  const rejected=await request(ids.finance,prefix+"/refunds?status=REJECTED&limit=1");expect(rejected.body.items[0].status).toBe("REJECTED");
  const activity=await request(ids.operator,prefix+"/orders/"+orderIdForBrowser+"/activity?limit=1");expect(activity.body.nextCursor).toBeTruthy();
  const later=await request(ids.operator,prefix+"/orders/"+orderIdForBrowser+"/activity?limit=1&cursor="+activity.body.nextCursor);expect(later.body.items[0].id).not.toBe(activity.body.items[0].id);
  expect((await request(ids.operator,prefix+"/orders/"+orderIds[0]+"/activity?cursor="+activity.body.nextCursor)).status).toBe(400);
 },30000);
 it("refuses a real DB dispatch beyond the safe retry horizon without releasing the hold",async()=>{
  const before=refundCalls;
  const requested=await request(ids.operator,prefix+"/orders/"+orderIdForBrowser+"/refunds","POST",{amountMinor:1000,reason:"OTHER",note:"Horizon uncertainty fixture"});expect(requested.status).toBe(201);
  const refundId=Receipt.parse(requested.body).resourceId;
  const view=await detail(ids.finance,orderIdForBrowser),fingerprint=view.refunds.find(r=>r.id===refundId)!.approvalFingerprint;
  const approved=await request(ids.finance,prefix+"/refunds/"+refundId+"/approve","POST",{fingerprint});expect(approved.status).toBe(202);
  const op=Receipt.parse(approved.body).operationId!;
  // Explicitly simulate persisted evidence of a possible send 21h ago; no external call.
  await pool.query("UPDATE operations SET first_possible_submit_at=clock_timestamp()-interval '21 hours',state='UNKNOWN' WHERE id=$1",[op]);
  await pool.query("UPDATE refunds SET status='UNKNOWN' WHERE id=$1",[refundId]);
  await pool.query("UPDATE payments SET active_refund_id=$1 WHERE tenant_id=$2",[refundId,ids.tenant]);
  const job=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE operation_id=$1 AND kind='REFUND_SUBMIT'",[op])).rows[0]!;
  const claim=await domain.claim(job.id);expect(claim).not.toBeNull();const work=await domain.loadClaim(claim!);if(work.kind!=="OPERATION")throw Error("Missing operation");
  expect(await domain.authorizeDispatch(claim!,op,work.context.paramsHash!,10000)).toBeNull();
  expect(await domain.finish(claim!,{kind:"RETRY",code:"FIXTURE_HORIZON",nextRunAt:new Date().toISOString()})).toBe(true);
  await runner.runOne(job.id);
  expect(refundCalls).toBe(before);
  const current=await detail(ids.operator,orderIdForBrowser);expect(current.payment?.heldMinor).toBe(1000);expect(current.refunds.find(r=>r.id===refundId)?.status).toBe("UNKNOWN");
 },30000);
 it("presents the actual last-unit conflict in two browser contexts and allows release and reuse",async()=>{
  const sku=randomUUID();await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'CONFLICT-01','Conflict test item',10000)",[ids.tenant,sku]);await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,sku]);
  const orderIds=[] as string[];for(let i=0;i<2;i++){const r=await request(ids.operator,prefix+"/orders","POST",{skuId:sku,quantity:1});expect(r.status).toBe(201);orderIds.push(Receipt.parse(r.body).resourceId);}
  const browser=await chromium.launch();const contexts=await Promise.all([0,1].map(()=>browser.newContext({extraHTTPHeaders:headers(ids.operator),viewport:{width:1440,height:1000}})));
  try{
   const pages=await Promise.all(contexts.map(c=>c.newPage()));
   await Promise.all(pages.map((p,i)=>p.goto(base+"/orders/"+orderIds[i])));
   const responses=await Promise.all(pages.map(async p=>{const [res]=await Promise.all([p.waitForResponse(r=>r.url().endsWith("/reserve")&&r.request().method()==="POST"),p.getByRole("button",{name:"Reserve stock",exact:true}).click()]);return res.status();}));
   expect([...responses].sort()).toEqual([200,409]);
   const winner=responses.indexOf(200),loser=1-winner,w=pages[winner]!,l=pages[loser]!;
   await l.getByText("Only 0 units available; requested 1. No stock reserved.",{exact:true}).waitFor();
   expect((await detail(ids.operator,orderIds[loser]!)).status).toBe("DRAFT");
   expect((await detail(ids.operator,orderIds[winner]!)).status).toBe("RESERVED");
   await mkdir("test-results/integrated/conflicts",{recursive:true});await l.screenshot({path:"test-results/integrated/conflicts/last-unit.png",fullPage:true});
   await w.getByRole("button",{name:"Start checkout",exact:true}).waitFor();await w.getByRole("button",{name:"Cancel order",exact:true}).click();
   await w.getByText("Cancellation accepted.",{exact:true}).waitFor();expect((await detail(ids.operator,orderIds[winner]!)).status).toBe("CANCELED");
   await l.getByRole("button",{name:"Refresh order",exact:true}).click();await l.getByRole("button",{name:"Reserve stock",exact:true}).click();await l.getByRole("button",{name:"Start checkout",exact:true}).waitFor();
   expect((await pool.query("SELECT on_hand,reserved FROM inventory WHERE tenant_id=$1 AND sku_id=$2",[ids.tenant,sku])).rows).toEqual([{on_hand:"1",reserved:"1"}]);
  }finally{for(const c of contexts)await c.close();await browser.close();}
 },60000);
 it("measures mixed-state list, detail and inventory at approved local scale",async()=>{
  for(const t of [ids.tenant,ids.foreignTenant]){
   const actor=t===ids.tenant?ids.operator:ids.foreignUser;
   await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) SELECT $1,gen_random_uuid(),'PERF-'||i,'Synthetic item '||i,10000 FROM generate_series(1,50) AS i",[t]);
   await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) SELECT tenant_id,id,100 FROM catalog_skus WHERE tenant_id=$1 AND code LIKE 'PERF-%'",[t]);
   await pool.query("INSERT INTO orders(tenant_id,id,number,sku_id,quantity,unit_price_minor,status) SELECT s.tenant_id,gen_random_uuid(),'PERF-'||s.id||'-'||i,s.id,1,s.unit_price_minor,CASE WHEN i<=4 THEN 'DRAFT' WHEN i<=8 THEN 'RESERVED' WHEN i<=12 THEN 'PAYMENT_PENDING' ELSE 'PAID' END FROM catalog_skus s CROSS JOIN generate_series(1,20) i WHERE s.tenant_id=$1 AND s.code LIKE 'PERF-%'",[t]);
   await pool.query("INSERT INTO reservations(tenant_id,id,order_id,sku_id,quantity,status,expires_at) SELECT tenant_id,gen_random_uuid(),id,sku_id,1,CASE WHEN status='PAID' THEN 'COMMITTED' ELSE 'ACTIVE' END,clock_timestamp()+interval '30 minutes' FROM orders WHERE tenant_id=$1 AND number LIKE 'PERF-%' AND status<>'DRAFT'",[t]);
   await pool.query("UPDATE inventory i SET reserved=8,on_hand=92,committed_lifetime=8 FROM catalog_skus s WHERE s.tenant_id=i.tenant_id AND s.id=i.sku_id AND s.tenant_id=$1 AND s.code LIKE 'PERF-%'",[t]);
   await pool.query("INSERT INTO payments(tenant_id,id,order_id,amount_minor,status,account,captured_minor,held_minor,refunded_minor) SELECT tenant_id,gen_random_uuid(),id,10000,CASE WHEN status='PAID' THEN 'SUCCEEDED' ELSE 'AWAITING_PAYMENT' END,'perf-fixture',CASE WHEN status='PAID' THEN 10000 ELSE 0 END,CASE WHEN status='PAID' THEN 1000 ELSE 0 END,CASE WHEN status='PAID' THEN 2000 ELSE 0 END FROM orders WHERE tenant_id=$1 AND number LIKE 'PERF-%' AND status IN ('PAID','PAYMENT_PENDING')",[t]);
   await pool.query("INSERT INTO refunds(tenant_id,id,payment_id,amount_minor,reason,note,status,requester_id,fingerprint,expires_at,account) SELECT p.tenant_id,gen_random_uuid(),p.id,1000,'OTHER','Synthetic performance fixture',CASE WHEN i=1 THEN 'REQUESTED' ELSE 'SUCCEEDED' END,$2,'sha256:'||repeat('a',64),clock_timestamp()+interval '24 hours',p.account FROM payments p JOIN orders o ON o.tenant_id=p.tenant_id AND o.id=p.order_id CROSS JOIN generate_series(1,3) i WHERE p.tenant_id=$1 AND o.number LIKE 'PERF-%' AND p.status='SUCCEEDED'",[t,actor]);
   await pool.query("INSERT INTO activity(tenant_id,id,aggregate_type,aggregate_id,type,actor_kind,actor_id,correlation_id,summary,data) SELECT o.tenant_id,gen_random_uuid(),'ORDER',o.id,'ORDER_CREATED','USER',$2,'perf-fixture','Synthetic performance history',jsonb_build_object('from',NULL,'to','DRAFT') FROM orders o CROSS JOIN generate_series(1,8) i WHERE o.tenant_id=$1 AND o.number LIKE 'PERF-%'",[t,actor]);
  }
  // Representative populated database: refresh planner statistics after bulk fixture inserts.
  await pool.query("ANALYZE orders; ANALYZE catalog_skus; ANALYZE reservations; ANALYZE payments; ANALYZE refunds; ANALYZE inventory; ANALYZE activity; ANALYZE jobs; ANALYZE operations");
  const counts=(await pool.query("SELECT tenant_id,status,count(*)::int AS n FROM orders WHERE number LIKE 'PERF-%' GROUP BY tenant_id,status ORDER BY tenant_id,status")).rows;
  console.log("PERF_MIXED_COUNTS="+JSON.stringify(counts));
  const id=(await pool.query<{id:string}>("SELECT id FROM orders WHERE tenant_id=$1 AND number LIKE 'PERF-%' AND status='PAID' LIMIT 1",[ids.tenant])).rows[0]!.id;
  for(const [name,path] of [["orders",prefix+"/orders?search=PERF&limit=25"],["detail",prefix+"/orders/"+id],["inventory",prefix+"/inventory?search=PERF&limit=25"]] as const){
   const times:number[]=[];await request(ids.operator,path);
   for(let batch=0;batch<20;batch++)await Promise.all(Array.from({length:5},async(_,i)=>{const start=performance.now(),r=await request(i%2?ids.finance:ids.operator,path);times.push(performance.now()-start);expect(r.status).toBe(200);}));
   times.sort((a,b)=>a-b);const p95=times[Math.ceil(times.length*.95)-1]!;
   console.log("PERF_"+name.toUpperCase()+"_P50_MS="+times[49]!.toFixed(2)+" P95_MS="+p95.toFixed(2)+" n=100 concurrency=5; local synthetic mixed-state fixture");
   expect(p95).toBeLessThan(300);
  }
 },60000);

 it("measures durable local mutation receipts, signed webhook acknowledgment and due-job pickup",async()=>{
  const measures=async(name:string,fn:(i:number)=>Promise<void>)=>{const times:number[]=[];for(let batch=0;batch<20;batch++)await Promise.all(Array.from({length:5},async(_,i)=>{const start=performance.now();await fn(batch*5+i);times.push(performance.now()-start);}));times.sort((a,b)=>a-b);const p95=times[94]!;console.log("PERF_"+name+"_P50_MS="+times[49]!.toFixed(2)+" P95_MS="+p95.toFixed(2)+" n=100 concurrency=5");expect(p95).toBeLessThan(500);};
  await measures("MUTATION_RECEIPT",async()=>{const r=await request(ids.operator,prefix+"/orders","POST",{skuId:ids.sku,quantity:1});expect(r.status).toBe(201);Receipt.parse(r.body);});
  const marker=randomUUID().replaceAll("-","");
  await measures("WEBHOOK_ACK",async i=>{const raw=JSON.stringify({id:"evt_perf_"+marker+"_"+i,object:"event",type:"payment_intent.succeeded",api_version:STRIPE_API_VERSION,created:Math.floor(Date.now()/1000),livemode:false,data:{object:{id:"pi_perf_"+marker+"_"+i}}});const signature=stripe.webhooks.generateTestHeaderString({payload:raw,secret:webhookSecret});const r=await fetch(base+"/webhooks/stripe",{method:"POST",headers:{"content-type":"application/json","stripe-signature":signature},body:raw});expect(r.status).toBe(200);await r.json();});
  const pending=(await pool.query<{id:string;next_run_at:Date}>("SELECT j.id,j.next_run_at FROM jobs j JOIN webhook_inbox w ON w.id=j.target_id WHERE j.kind='INBOX_PROCESS' AND w.event_id LIKE $1 AND j.state='QUEUED'",["evt_perf_"+marker+"_%"])).rows;expect(pending).toHaveLength(100);
  const delays:number[]=[];for(let start=0;start<100;start+=5)await Promise.all(pending.slice(start,start+5).map(async j=>{const claim=await domain.claim(j.id);expect(claim).not.toBeNull();delays.push(Math.max(0,Date.now()-j.next_run_at.getTime()));expect(await domain.finish(claim!,{kind:"DONE"})).toBe(true);}));
  delays.sort((a,b)=>a-b);console.log("PERF_DUE_PICKUP_P95_MS="+delays[94]!.toFixed(2)+" n=100 concurrency=5 explicit healthy local claims");expect(delays[94]).toBeLessThan(120000);
 },60000);
 it("measures local production-bundle size, desktop and throttled mobile paint and keyboard responsiveness",async()=>{
  const assets=await readdir("apps/web/dist/assets");
  let gzipBytes=0;for(const file of assets.filter(x=>x.endsWith(".js")))gzipBytes+=gzipSync(await readFile("apps/web/dist/assets/"+file)).length;
  console.log("UI_INITIAL_JS_GZIP_BYTES="+gzipBytes);expect(gzipBytes).toBeLessThanOrEqual(300*1024);
  const browser=await chromium.launch();
  try{
   for(const mobile of [false,true]){
    const lcp:number[]=[],cls:number[]=[],interaction:number[]=[];
    for(let run=0;run<5;run++){
     const ctx=await browser.newContext({extraHTTPHeaders:headers(ids.operator),viewport:mobile?{width:360,height:800}:{width:1440,height:1000},deviceScaleFactor:mobile?2:1,isMobile:mobile,hasTouch:mobile});
     try{
      const page=await ctx.newPage(),cdp=await ctx.newCDPSession(page);
      if(mobile){await cdp.send("Network.enable");await cdp.send("Network.emulateNetworkConditions",{offline:false,latency:40,downloadThroughput:500000,uploadThroughput:375000,connectionType:"cellular4g"});await cdp.send("Emulation.setCPUThrottlingRate",{rate:4});}
      await page.addInitScript(()=>{
       const metrics={lcp:0,cls:0,keys:[] as number[]};
       Object.defineProperty(window,"__cosMetrics",{value:metrics});
       new PerformanceObserver(list=>{for(const e of list.getEntries())metrics.lcp=e.startTime;}).observe({type:"largest-contentful-paint",buffered:true});
       new PerformanceObserver(list=>{for(const e of list.getEntries()){const x=e as PerformanceEntry&{hadRecentInput:boolean;value:number};if(!x.hadRecentInput)metrics.cls+=x.value;}}).observe({type:"layout-shift",buffered:true});
       window.addEventListener("keydown",()=>{const start=performance.now();requestAnimationFrame(()=>requestAnimationFrame(()=>metrics.keys.push(performance.now()-start)));},{capture:true});
      });
      await page.goto(base+"/?search=PERF");await page.locator(".order-row").first().waitFor();
      await page.waitForFunction(()=>Boolean((window as unknown as {__cosMetrics:{lcp:number}}).__cosMetrics.lcp));
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      const m=await page.evaluate(()=>(window as unknown as {__cosMetrics:{lcp:number;cls:number;keys:number[]}}).__cosMetrics);
      lcp.push(m.lcp);cls.push(m.cls);
      const input=page.getByLabel("Search orders",{exact:true});await input.focus();
      for(let i=0;i<4;i++){await page.keyboard.press("Backspace");await page.keyboard.press("F");}
      await page.waitForFunction(()=>(window as unknown as {__cosMetrics:{keys:number[]}}).__cosMetrics.keys.length>=8);
      interaction.push(...await page.evaluate(()=>(window as unknown as {__cosMetrics:{keys:number[]}}).__cosMetrics.keys));
     }finally{await ctx.close();}
    }
    lcp.sort((a,b)=>a-b);interaction.sort((a,b)=>a-b);
    const median=lcp[2]!,p95=interaction[Math.ceil(interaction.length*.95)-1]!,maxCls=Math.max(...cls);
    console.log("UI_"+(mobile?"MOBILE_4X_FAST4G":"DESKTOP")+"_LCP_MEDIAN_MS="+median.toFixed(2)+" CLS_MAX="+maxCls.toFixed(3)+" KEY_TO_TWO_RAF_P95_MS="+p95.toFixed(2)+" runs=5 keys="+interaction.length);
    expect(median).toBeLessThanOrEqual(2500);expect(maxCls).toBeLessThanOrEqual(.1);expect(p95).toBeLessThanOrEqual(200);
   }
  }finally{await browser.close();}
 },120000);
});
