import express from "express";
import type { Request,Response,NextFunction } from "express";
import {randomBytes,randomUUID,timingSafeEqual} from "node:crypto";
import {Id,MutationHeaders,VersionedCommand,OrdersQuery,InventoryQuery,RefundsQuery,ActivityQuery,errorStatuses,ApiError} from "../../../packages/contracts/src/index.js";
import type {ActorContext} from "../../../packages/contracts/src/index.js";
import {CommerceCommands} from "../../../packages/db/src/commerce.js";
import {CommerceReads} from "../../../packages/db/src/reads.js";
import {reserveStock} from "../../../packages/db/src/reserve.js";
import {DomainError} from "../../../packages/domain/src/errors.js";
import type {AiProposalService} from "./ai/service.js";

export type Identity={userId:string;csrfToken:string};
export type IdentityProvider={resolve(req:Request):Promise<Identity|null>;logout(req:Request,res:Response):Promise<void>};
export type AppConfig={origin:string;staticDir?:string;maintenance?:boolean;commit?:string;mutationLimit?:number;logRequests?:boolean;ai?:AiProposalService;identity:IdentityProvider;commands:CommerceCommands;reads:CommerceReads;immediateCheckout?:(jobId:string)=>Promise<void>;webhook?:(raw:Buffer,signature:string)=>Promise<{status:200|400|503}>};
function secureEqual(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
export function createApp(config:AppConfig){
 const app=express();app.disable("x-powered-by");
 const limits=new Map<string,{count:number;until:number}>();
 function rateLimit(userId:string){const now=Date.now(),max=config.mutationLimit??120;for(const [id,entry] of limits)if(entry.until<=now)limits.delete(id);const current=limits.get(userId);if(current&&current.count>=max)throw new DomainError("RATE_LIMITED");if(!current&&limits.size>=10000)throw new DomainError("RATE_LIMITED");if(current)current.count++;else limits.set(userId,{count:1,until:now+60000});}
 app.get("/health/live",(_req,res)=>res.set("Cache-Control","no-store").json({status:"ok",commit:config.commit??"local"}));
 app.get("/health/ready",async(_req,res)=>{try{const q=await config.commands.pool.query<{count:string}>("SELECT count(*) FROM schema_migrations WHERE name IN ('001_orders_stock.sql','002_payments_jobs.sql','003_read_indexes.sql','004_audit_integrity.sql','005_membership_lock.sql')");if(Number(q.rows[0]?.count)!==5)throw Error("Schema not ready");if(config.ai&&!(await config.commands.pool.query("SELECT 1 FROM schema_migrations WHERE name='006_ai_proposals.sql'")).rowCount)throw Error("AI schema not ready");res.set("Cache-Control","no-store").json({status:"ready",schemaVersion:config.ai?6:5,commit:config.commit??"local"});}catch{res.set("Cache-Control","no-store").status(503).json({status:"not_ready"});}});
 app.use((req,res,next)=>{const started=performance.now();res.set({"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"same-origin","X-Frame-Options":"DENY","X-Request-Id":randomUUID()});if(config.logRequests)res.once("finish",()=>console.log(JSON.stringify({level:res.statusCode>=500?"error":"info",service:"api",commit:config.commit??"local",requestId:res.getHeader("X-Request-Id"),method:req.method,route:req.route?.path??"unmatched",status:res.statusCode,errorCode:res.locals.errorCode??null,latencyMs:Math.round(performance.now()-started)})));next();});
 if(config.webhook)app.post("/webhooks/stripe",express.raw({type:"application/json",limit:"256kb"}),async(req,res)=>{const signature=req.get("stripe-signature");if(!Buffer.isBuffer(req.body)||!signature){res.sendStatus(400);return;}const out=await config.webhook!(req.body,signature);res.status(out.status).json(out.status===200?{received:true}:{error:"Webhook not accepted"});});
 app.use(express.json({limit:"32kb"}));
 async function identity(req:Request){const i=await config.identity.resolve(req);if(!i)throw new DomainError("UNAUTHENTICATED");return i;}
 async function actor(req:Request,res:Response):Promise<ActorContext>{const i=await identity(req);return {tenantId:validId(req.params.tenantId),actorId:i.userId,roles:[],requestId:String(res.getHeader("X-Request-Id"))};}
 async function mutation(req:Request,res:Response){
  const i=await identity(req);if(config.maintenance)throw new DomainError("TEMPORARILY_UNAVAILABLE");if(!req.is("application/json"))throw new DomainError("VALIDATION_ERROR");const headers=MutationHeaders.safeParse(req.headers);if(!headers.success||headers.data.origin!==config.origin||!secureEqual(headers.data["x-csrf-token"],i.csrfToken))throw new DomainError("CSRF_INVALID");
  rateLimit(i.userId);
  return {actor:{tenantId:validId(req.params.tenantId),actorId:i.userId,roles:[] as ActorContext["roles"],requestId:String(res.getHeader("X-Request-Id"))},key:headers.data["idempotency-key"]};
 }
 const id=(req:Request)=>validId(req.params.id);
 function validId(input:unknown){const parsed=Id.safeParse(input);if(!parsed.success)throw new DomainError("INVALID_ID");return parsed.data;}
 app.get("/api/v1/session",async(req,res)=>{const i=await identity(req);res.json(await config.reads.session(i.userId,i.csrfToken));});
 app.post("/api/v1/session/logout",async(req,res)=>{const i=await identity(req);if(req.get("origin")!==config.origin||!secureEqual(req.get("x-csrf-token")??"",i.csrfToken))throw new DomainError("CSRF_INVALID");await config.identity.logout(req,res);res.sendStatus(204);});
 const p="/api/v1/tenants/:tenantId";
 app.get("/api/v1/ai/status",async(req,res)=>{await identity(req);res.json(config.ai?.availability()??{enabled:false,mode:null});});
 if(config.ai){const ai=config.ai;app.get(p+"/refunds/:id/ai-proposal",async(req,res)=>res.json(await ai.evidenceForRefund(await actor(req,res),id(req))));app.post(p+"/orders/:id/ai/proposals",async(req,res)=>{const a=await mutation(req,res);res.json(await ai.propose(a.actor,id(req),a.key,req.body));});app.post(p+"/ai/proposals/:id/request",async(req,res)=>{const a=await mutation(req,res);res.status(201).json(await ai.confirm(a.actor,id(req),a.key,req.body));});}
 app.get(p+"/orders",async(req,res)=>res.json(await config.reads.orders(await actor(req,res),OrdersQuery.parse(req.query))));
 app.get(p+"/orders/:id",async(req,res)=>res.json(await config.reads.order(await actor(req,res),id(req))));
 app.get(p+"/inventory",async(req,res)=>res.json(await config.reads.inventory(await actor(req,res),InventoryQuery.parse(req.query))));
 app.get(p+"/orders/:id/activity",async(req,res)=>res.json(await config.reads.activity(await actor(req,res),id(req),ActivityQuery.parse(req.query))));
 app.get(p+"/refunds",async(req,res)=>res.json(await config.reads.refunds(await actor(req,res),RefundsQuery.parse(req.query))));
 app.get(p+"/refunds/:id",async(req,res)=>res.json(await config.reads.refund(await actor(req,res),id(req))));
 app.get(p+"/operations/:id",async(req,res)=>{const op=await config.reads.getOperation(await actor(req,res),id(req));if(!op)throw new DomainError("NOT_FOUND");res.json(op);});
 app.post(p+"/orders",async(req,res)=>{const a=await mutation(req,res),out=await config.commands.createOrder(a.actor,a.key,req.body);res.location(p.replace(":tenantId",a.actor.tenantId)+"/orders/"+out.resourceId).status(201).json(out);});
 app.post(p+"/orders/:id/reserve",async(req,res)=>{const a=await mutation(req,res);res.json(await reserveStock(config.commands.pool,a.actor,id(req),a.key,VersionedCommand.parse(req.body).expectedVersion));});
 app.post(p+"/orders/:id/cancel",async(req,res)=>{const a=await mutation(req,res);const out=await config.commands.cancel(a.actor,id(req),a.key,VersionedCommand.parse(req.body).expectedVersion);res.status(out.operationId?202:200).json(out);});
 app.post(p+"/orders/:id/checkout",async(req,res)=>{const a=await mutation(req,res);const out=await config.commands.startCheckout(a.actor,id(req),a.key,VersionedCommand.parse(req.body).expectedVersion);
  // Optional bounded shared runner; caller must await and leave durable job for recovery on failure.
  if(config.immediateCheckout)try{await config.immediateCheckout(out.jobId);}catch{/* durable receipt still valid */}
  res.status(202).json(out.receipt);
 });
 app.post(p+"/orders/:id/refunds",async(req,res)=>{const a=await mutation(req,res);res.status(201).json(await config.commands.requestRefund(a.actor,id(req),a.key,req.body));});
 for(const decision of ["approve","reject","withdraw"] as const)app.post(p+"/refunds/:id/"+decision,async(req,res)=>{const a=await mutation(req,res);res.status(decision==="approve"?202:200).json(await config.commands.decideRefund(a.actor,id(req),a.key,decision,req.body));});
 app.post(p+"/orders/:id/reconcile",async(req,res)=>{const a=await mutation(req,res);res.status(202).json(await config.commands.requestReconciliation(a.actor,id(req),a.key));});
 app.use("/api",(_req,res)=>res.status(404).json({error:{code:"NOT_FOUND",message:"Resource not found",requestId:String(res.getHeader("X-Request-Id")),retryable:false}}));
 if(config.staticDir){const directory=config.staticDir;app.use(express.static(directory,{index:"index.html",dotfiles:"deny"}));app.get(["/orders/:id","/inventory","/refunds"],(_req,res)=>res.sendFile("index.html",{root:directory}));}
 app.use((err:unknown,_req:Request,res:Response,_next:NextFunction)=>{
  const bad=err instanceof Error&&(err.name==="ZodError"||("type" in err&&err.type==="entity.too.large")),json=err instanceof SyntaxError;
  const code=err instanceof DomainError?err.code:bad?"VALIDATION_ERROR":json?"MALFORMED_JSON":"INTERNAL_ERROR";
  res.locals.errorCode=code;const status=errorStatuses[code];if(status===429)res.set("Retry-After","60");res.status(status).json(ApiError.parse({error:{code,message:code==="INTERNAL_ERROR"?"Request could not be completed":code.toLowerCase().replaceAll("_"," "),requestId:String(res.getHeader("X-Request-Id")),retryable:status===503,...(err instanceof DomainError?{details:err.details}:{})}}));
 });
 return app;
}
// Test-only identity injection. No production header-based auth or public demo identity.
export function testIdentity(allowed:ReadonlySet<string>,secret:string):IdentityProvider{
 if(process.env.NODE_ENV!=="test"||process.env.COMMERCEOS_TEST_AUTH!=="1")throw Error("Test identity disabled");
 const csrfToken=randomBytes(32).toString("hex");
 return {async resolve(req){const id=req.get("x-test-user");return req.get("x-test-secret")===secret&&id&&allowed.has(id)?{userId:id,csrfToken}:null;},async logout(){/* no persistent test session */}};
}
