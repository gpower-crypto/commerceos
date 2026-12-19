import express from "express";
import {resolve} from "node:path";
import {createPool} from "../../../packages/db/src/pool.js";
import {CommerceCommands} from "../../../packages/db/src/commerce.js";
import {CommerceReads} from "../../../packages/db/src/reads.js";
import {PgDurable} from "../../../packages/db/src/durable.js";
import {StripeAdapter,sandboxStripe,verifySandboxConfiguration} from "../../worker/src/stripe-provider.js";
import {Runner} from "../../worker/src/runner.js";
import {ingestStripeWebhook} from "../../worker/src/webhook.js";
import {googleIdentity} from "./identity.js";
import {createApp} from "./app.js";

function required(key:string){const value=process.env[key];if(!value)throw Error("Missing environment variable "+key);return value;}
const origin=new URL(required("APP_ORIGIN")).origin;
const pool=createPool(required("DATABASE_URL"));
const account=required("STRIPE_ACCOUNT_ID"),paymentMethodConfiguration=required("STRIPE_PAYMENT_METHOD_CONFIGURATION");
const stripe=sandboxStripe(required("STRIPE_SANDBOX_SECRET_KEY"));
try{
 // Real provider startup fails closed; never substitutes a simulator.
 await verifySandboxConfiguration(stripe,account,paymentMethodConfiguration);
 const durable=new PgDurable(pool),runner=new Runner(durable,new StripeAdapter(stripe,account,paymentMethodConfiguration));
 if(process.argv.includes("--worker")){
  let running=true;process.on("SIGINT",()=>{running=false});process.on("SIGTERM",()=>{running=false});
  let lastSweep=0;
  while(running){
   if(Date.now()-lastSweep>=60000){await durable.scheduleSweeps();lastSweep=Date.now();}
   const worked=await runner.runOne();
   if(!worked)await new Promise(resolve=>setTimeout(resolve,1000));
  }
  await pool.end();
 }else{
  const secure=origin.startsWith("https:");
  const auth=await googleIdentity(pool,{origin,clientId:required("GOOGLE_CLIENT_ID"),clientSecret:required("GOOGLE_CLIENT_SECRET"),sessionSecret:required("SESSION_SECRET"),secure});
  const server=express();server.disable("x-powered-by");
  if(secure)server.set("trust proxy",1);
  server.use((_req,res,next)=>{res.set("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com");next();});
  // Webhook handler does not use session identity. No fake identity adapter in this entry.
  server.use(auth.router);
  server.use(createApp({origin,identity:auth.identity,commands:new CommerceCommands(pool,{account,origin,paymentMethodConfiguration}),reads:new CommerceReads(pool),staticDir:resolve("apps/web/dist"),immediateCheckout:async id=>{await runner.runOne(id,true);},webhook:(raw,signature)=>ingestStripeWebhook({raw,signature,secret:required("STRIPE_WEBHOOK_SECRET"),account,stripe,inbox:durable})}));
  const port=Number(process.env.PORT??4173);
  const listener=server.listen(port,process.env.HOST??"127.0.0.1",()=>console.log("CommerceOS listening on port "+port));
  const stop=()=>listener.close(()=>{void pool.end();});process.on("SIGINT",stop);process.on("SIGTERM",stop);
 }
}catch(e){await pool.end();throw e;}
