// Standalone LOCAL TEST HARNESS. Not imported by the production server; no real provider or identity network calls.
import express from "express";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {createPool} from "../../../packages/db/src/pool.js";
import {CommerceCommands} from "../../../packages/db/src/commerce.js";
import {CommerceReads} from "../../../packages/db/src/reads.js";
import {PgDurable} from "../../../packages/db/src/durable.js";
import {reserveStock} from "../../../packages/db/src/reserve.js";
import {TestProvider} from "../../worker/src/test-provider.js";
import {Runner} from "../../worker/src/runner.js";
import {testSessionIdentity} from "./identity.js";
import {createApp} from "./app.js";
import {AiProposalService} from "./ai/service.js";
import {FixtureProposalModel} from "./ai/model.js";
import type {ActorContext,PaymentObservation} from "../../../packages/contracts/src/index.js";

if(process.env.NODE_ENV!=="test"||process.env.COMMERCEOS_TEST_AUTH!=="1"||process.env.COMMERCEOS_LOCAL_REVIEW!=="1")throw Error("Explicit local test review flags required");
const origin="http://127.0.0.1:4173",database=process.env.TEST_DATABASE_URL??"postgresql://commerceos_local:commerceos_local_only@127.0.0.1:55432/commerceos_test",url=new URL(database);
if(url.hostname!=="127.0.0.1"||url.port!=="55432"||url.pathname!=="/commerceos_test")throw Error("Use dedicated disposable loopback test DB, not sandbox DB");
if(process.env.STRIPE_SANDBOX_SECRET_KEY||process.env.GOOGLE_CLIENT_SECRET||process.env.OPENAI_API_KEY)throw Error("Unset external credentials before starting review harness");
const schema="review_"+randomUUID().replaceAll("-","");
const admin=createPool(database),pool=createPool(database,"-c search_path="+schema);
const account="simulated-local",provider=new TestProvider(account,origin),domain=new PgDurable(pool),runner=new Runner(domain,provider),commands=new CommerceCommands(pool,{account,origin,paymentMethodConfiguration:"pmc_fixture"}),reads=new CommerceReads(pool);
const tenant="10000000-0000-4000-8000-000000000001",foreign="10000000-0000-4000-8000-000000000002";
const people=[
 {id:"20000000-0000-4000-8000-000000000001",subject:"alex",name:"Alex Morgan",tenant,role:"operator"},
 {id:"20000000-0000-4000-8000-000000000002",subject:"sam",name:"Sam Rivera",tenant,role:"finance"},
 {id:"20000000-0000-4000-8000-000000000003",subject:"taylor",name:"Taylor Chen",tenant,role:"viewer"},
 {id:"20000000-0000-4000-8000-000000000004",subject:"jordan",name:"Jordan Lee",tenant:foreign,role:"operator"}
] as const;
const actor=(person:typeof people[number]):ActorContext=>({tenantId:person.tenant,actorId:person.id,roles:[person.role],requestId:"review-"+randomUUID()});
const operator=actor(people[0]),finance=actor(people[1]);
async function notify(p:PaymentObservation){
 const stored=await domain.ingestVerifiedEvent({event:{schemaVersion:1,provider:"stripe",account,eventId:"evt_review_"+randomUUID(),eventType:"payment_intent.succeeded",objectId:p.paymentIntentId,providerCreatedAt:new Date().toISOString(),receivedAt:new Date().toISOString(),livemode:false,status:"RECEIVED"},checkoutSessionId:null,paymentIntentId:p.paymentIntentId,refundId:null,operationHint:p.operationId});
 await runner.runOne(stored.jobId);
}
async function seed(){
 await admin.query("CREATE SCHEMA "+schema);
 const migrationUrl=new URL(database);migrationUrl.searchParams.set("options","-c search_path="+schema);
 const migration=spawnSync(process.execPath,["packages/db/scripts/migrate.mjs"],{env:{...process.env,DATABASE_URL:migrationUrl.href},encoding:"utf8"});
 if(migration.status!==0)throw Error("Local review migration failed: "+migration.stderr);
 await pool.query("INSERT INTO tenants VALUES($1,'Northstar Supply'),($2,'Cedar Workshop')",[tenant,foreign]);
 for(const p of people){
  await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'https://accounts.google.com',$2,$3)",[p.id,p.subject,p.name]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,$3)",[p.tenant,p.id,p.role]);
 }
 // A second membership demonstrates real tenant switching without changing roles.
 await pool.query("INSERT INTO memberships VALUES($1,$2,'viewer')",[foreign,people[0].id]);
 const products=[["BAG-01","Field bag",10000,12],["KIT-02","Trail kit",7500,24],["CASE-03","Utility case",4500,8],["BOT-04","Insulated bottle",3200,18],["PACK-05","Weekend pack",12500,6]] as const;
 const skus:string[]=[];
 for(const [code,name,price,stock] of products){const id=randomUUID();skus.push(id);await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,$3,$4,$5)",[tenant,id,code,name,price]);await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,$3)",[tenant,id,stock]);}
 const foreignSku=randomUUID();await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'CED-01','Workshop apron',4000)",[foreign,foreignSku]);await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,5)",[foreign,foreignSku]);await commands.createOrder(actor(people[3]),randomUUID(),{skuId:foreignSku,quantity:1});
 async function create(index:number,state:"draft"|"reserved"|"checkout"|"paid"){
  const o=await commands.createOrder(operator,randomUUID(),{skuId:skus[index]!,quantity:1});
  if(state!=="draft")await reserveStock(pool,operator,o.resourceId,randomUUID());
  if(state==="checkout"||state==="paid"){const c=await commands.startCheckout(operator,o.resourceId,randomUUID());await runner.runOne(c.jobId);if(state==="paid"){const s=[...provider.checkouts.values()].find(v=>v.operationId===c.receipt.operationId)!;await notify(provider.pay(s.sessionId));}}
  return o.resourceId;
 }
 const paid=await create(0,"paid");
 const r=await commands.requestRefund(operator,paid,randomUUID(),{amountMinor:3000,reason:"PRICING_CORRECTION",note:"Agreed price adjustment"});
 const view=await reads.refund(finance,r.resourceId);const a=await commands.decideRefund(finance,r.resourceId,randomUUID(),"approve",{fingerprint:view.approvalFingerprint});
 const j=(await pool.query<{id:string}>("SELECT id FROM jobs WHERE operation_id=$1 AND kind='REFUND_SUBMIT'",[a.operationId])).rows[0]!;await runner.runOne(j.id);
 const waiting=await create(1,"paid");await commands.requestRefund(operator,waiting,randomUUID(),{amountMinor:1500,reason:"CUSTOMER_SERVICE",note:"Customer service adjustment"});
 await create(2,"checkout");await create(3,"reserved");await create(4,"draft");
}
await seed();
const auth=testSessionIdentity(pool,{origin,sessionSecret:randomUUID()+randomUUID(),secure:false},{
 async authorize(flow){return origin+"/__review/choose?state="+encodeURIComponent(flow.state);},
 async exchange(callback,flow){const p=people.find(p=>p.subject===callback.searchParams.get("code"));if(!p||callback.searchParams.get("state")!==flow.state)return null;return {iss:"https://accounts.google.com",sub:p.subject};}
});
const app=express();app.disable("x-powered-by");
app.use((req,res,next)=>{if(req.get("host")!=="127.0.0.1:4173"){res.sendStatus(403);return;}res.set({"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","Content-Security-Policy":"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; form-action 'self'"});next();});
app.use(auth.router);
const shell=(title:string,body:string)=>"<!doctype html><html lang='en'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>"+title+"</title><style>body{font:16px system-ui;background:#f6f7f5;color:#182825;margin:0;padding:40px 20px}main{max-width:560px;margin:auto;background:white;border:1px solid #d5deda;border-radius:12px;padding:28px}a,button{display:block;padding:12px;margin:10px 0;background:#125c50;color:white;border:0;border-radius:6px;text-decoration:none;font:inherit}p{line-height:1.55}</style><main><p>COMMERCEOS · LOCAL TEST HARNESS</p><h1>"+title+"</h1>"+body+"</main></html>";
app.get("/__review/choose",(req,res)=>{
 const state=typeof req.query.state==="string"&&/^[A-Za-z0-9_-]+$/.test(req.query.state)?req.query.state:"";
 if(!state){res.sendStatus(400);return;}
 res.send(shell("Choose a synthetic test identity","<p>Simulated Google identity. No actual account authentication or external money movement.</p>"+people.map(p=>"<a href='/auth/callback?state="+encodeURIComponent(state)+"&code="+p.subject+"'>"+p.name+" · "+p.role+"</a>").join("")));
});
app.get("/__review/checkout/:id",async(req,res)=>{
 const identity=await auth.identity.resolve(req),s=provider.checkouts.get(req.params.id);
 if(!identity||!s){res.sendStatus(404);return;}
 const q=(await pool.query<{tenant_id:string;order_id:string}>("SELECT tenant_id,order_id FROM payments WHERE checkout_session_id=$1",[s.sessionId])).rows[0];
 if(!q||!(await pool.query("SELECT 1 FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND role='operator'",[q.tenant_id,identity.userId])).rowCount){res.sendStatus(404);return;}
 res.set("Referrer-Policy","same-origin");
 res.send(shell("Simulated Checkout","<p>This is a local provider simulator. No card details or actual Stripe transaction.</p><p>USD "+(s.amountMinor/100).toFixed(2)+" · "+s.status+"</p>"+(s.status==="open"?"<form method='post'><input type='hidden' name='csrf' value='"+identity.csrfToken+"'><button>Confirm simulated payment</button></form>":"")+"<a href='/orders/"+q.order_id+"'>Return to order</a>"));
});
app.post("/__review/checkout/:id",express.urlencoded({extended:false,limit:"2kb"}),async(req,res)=>{
 const i=await auth.identity.resolve(req),s=provider.checkouts.get(req.params.id);
 if(!i||req.get("origin")!==origin||req.body.csrf!==i.csrfToken||!s||s.status!=="open"){res.sendStatus(403);return;}
 const q=(await pool.query<{tenant_id:string;order_id:string}>("SELECT tenant_id,order_id FROM payments WHERE checkout_session_id=$1",[s.sessionId])).rows[0];
 if(!q||!(await pool.query("SELECT 1 FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND role='operator'",[q.tenant_id,i.userId])).rowCount){res.sendStatus(404);return;}
 await notify(provider.pay(s.sessionId));res.redirect(303,"/orders/"+q.order_id);
});
app.get(["/","/orders/:id","/inventory","/refunds"],async(_req,res)=>{const html=await readFile(resolve("apps/web/dist/index.html"),"utf8");res.type("html").send(html.replace("</head>",'<meta name="commerceos-review" content="simulated"></head>'));});
app.use(createApp({origin,staticDir:resolve("apps/web/dist"),identity:auth.identity,commands,reads,ai:new AiProposalService(pool,new FixtureProposalModel()),immediateCheckout:async id=>{await runner.runOne(id,true);}}));
let busy=false;const timer=setInterval(async()=>{if(busy)return;busy=true;try{for(let i=0;i<10;i++)if(!await runner.runOne())break;}catch{console.error("Review worker failed");}finally{busy=false;}},1000);
const sweeps=setInterval(()=>{void domain.scheduleSweeps().catch(()=>console.error("Review sweep failed"));},60000);
const listener=app.listen(4173,"127.0.0.1",()=>console.log("LOCAL SIMULATED PRODUCT REVIEW: "+origin+"/auth/login (disposable schema "+schema+")"));
let stopping=false;
async function stop(){if(stopping)return;stopping=true;clearInterval(timer);clearInterval(sweeps);await new Promise<void>(r=>listener.close(()=>r()));while(busy)await new Promise(r=>setTimeout(r,50));auth.close();await pool.end();await admin.query("DROP SCHEMA "+schema+" CASCADE");await admin.end();}
process.on("SIGINT",()=>{void stop();});process.on("SIGTERM",()=>{void stop();});
