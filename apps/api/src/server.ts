import express from "express";
import {resolve} from "node:path";
import {createPool} from "../../../packages/db/src/pool.js";
import {CommerceCommands} from "../../../packages/db/src/commerce.js";
import {CommerceReads} from "../../../packages/db/src/reads.js";
import {PgDurable} from "../../../packages/db/src/durable.js";
import {operationalStatus} from "../../../packages/db/src/ops.js";
import {StripeAdapter,sandboxStripe,verifySandboxConfiguration} from "../../worker/src/stripe-provider.js";
import {Runner} from "../../worker/src/runner.js";
import {ingestStripeWebhook} from "../../worker/src/webhook.js";
import {googleIdentity} from "./identity.js";
import {createApp} from "./app.js";
import {AiProposalService} from "./ai/service.js";
import {ResponsesProposalModel} from "./ai/model.js";

function required(key:string){const value=process.env[key];if(!value)throw Error("Missing environment variable "+key);return value;}
const origin=new URL(required("APP_ORIGIN")).origin;
const pool=createPool(required("DATABASE_URL"));
const account=required("STRIPE_ACCOUNT_ID"),paymentMethodConfiguration=required("STRIPE_PAYMENT_METHOD_CONFIGURATION");
const stripe=sandboxStripe(required("STRIPE_SANDBOX_SECRET_KEY"));
if(process.env.COMMERCEOS_TEST_AUTH==="1"||process.env.COMMERCEOS_LOCAL_REVIEW==="1")throw Error("Test switches not permitted in real runtime");
try{
 // Real provider startup fails closed; never substitutes a simulator.
 await verifySandboxConfiguration(stripe,account,paymentMethodConfiguration);
 const aiEnabled=process.env.COMMERCEOS_AI_ENABLED==="1";
 if(aiEnabled){const aiSchema=await pool.query("SELECT 1 FROM schema_migrations WHERE name='006_ai_proposals.sql'");if(!aiSchema.rowCount)throw Error("AI migration required");}
 const schema=await pool.query<{count:string}>("SELECT count(*) FROM schema_migrations WHERE name IN (\'001_orders_stock.sql\',\'002_payments_jobs.sql\',\'003_read_indexes.sql\',\'004_audit_integrity.sql\',\'005_membership_lock.sql\')");
 if(Number(schema.rows[0]?.count)!==5)throw Error("Required migrations not applied");
 const durable=new PgDurable(pool),runner=new Runner(durable,new StripeAdapter(stripe,account,paymentMethodConfiguration));
 if(process.argv.includes("--worker")||process.argv.includes("--worker-once")){
  const once=process.argv.includes("--worker-once"),started=Date.now();
  let running=true;process.on("SIGINT",()=>{running=false});process.on("SIGTERM",()=>{running=false});
  let lastSweep=0;
  while(running&&(!once||Date.now()-started<40000)){
   if(Date.now()-lastSweep>=60000){await durable.scheduleSweeps();const status=await operationalStatus(pool);console.log(JSON.stringify({level:status.alerts.length?"warn":"info",service:"worker",event:"queue_health",commit:process.env.COMMERCEOS_COMMIT??"local",...status}));lastSweep=Date.now();}
   const worked=await runner.runOne();
   if(!worked){if(once)break;await new Promise(resolve=>setTimeout(resolve,1000));}
  }
  console.log(JSON.stringify({level:"info",service:"worker",commit:process.env.COMMERCEOS_COMMIT??"local",event:"worker_stopped",elapsedMs:Date.now()-started}));
  await pool.end();
 }else{
  const webhookSecret=required("STRIPE_WEBHOOK_SECRET");if(!webhookSecret.startsWith("whsec_"))throw Error("Expected webhook signing secret");
  const secure=origin.startsWith("https:");
  const auth=await googleIdentity(pool,{origin,clientId:required("GOOGLE_CLIENT_ID"),clientSecret:required("GOOGLE_CLIENT_SECRET"),sessionSecret:required("SESSION_SECRET"),secure});
  const server=express();server.disable("x-powered-by");
  if(secure)server.set("trust proxy",1);
  server.use((_req,res,next)=>{if(secure)res.set("Strict-Transport-Security","max-age=31536000");res.set("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com");next();});
  // Webhook handler does not use session identity. No fake identity adapter in this entry.
  server.use(auth.router);
  server.use(createApp({origin,...(aiEnabled?{ai:new AiProposalService(pool,new ResponsesProposalModel(required("COMMERCEOS_AI_MODEL"),required("OPENAI_API_KEY")))}:{}),logRequests:true,maintenance:process.env.COMMERCEOS_MAINTENANCE==="1",commit:process.env.COMMERCEOS_COMMIT??"local",identity:auth.identity,commands:new CommerceCommands(pool,{account,origin,paymentMethodConfiguration}),reads:new CommerceReads(pool),staticDir:resolve("apps/web/dist"),immediateCheckout:async id=>{await runner.runOne(id,true);},webhook:(raw,signature)=>ingestStripeWebhook({raw,signature,secret:webhookSecret,account,stripe,inbox:durable})}));
  const port=Number(process.env.PORT??4173);
  const listener=server.listen(port,process.env.HOST??"127.0.0.1",()=>console.log(JSON.stringify({level:"info",service:"api",commit:process.env.COMMERCEOS_COMMIT??"local",event:"listening",port})));
  const stop=()=>listener.close(()=>{auth.close();void pool.end();});process.on("SIGINT",stop);process.on("SIGTERM",stop);
 }
}catch(e){await pool.end();throw e;}
