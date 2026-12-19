// Execute against the isolated restore rehearsal DB, never a persistent sandbox.
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
if(!process.env.PREVIOUS_RUNTIME_DIR||!process.env.DATABASE_URL)throw Error("Previous runtime and disposable DB required");
const db=new URL(process.env.DATABASE_URL);
if(!["127.0.0.1","localhost"].includes(db.hostname)||!/^\/cos_(migrate|restore)_[0-9a-f]{12}$/.test(db.pathname))throw Error("Not a disposable rollback DB");
const root=resolve(process.env.PREVIOUS_RUNTIME_DIR);
const load=p=>import(pathToFileURL(resolve(root,p)).href);
const {createPool}=await load("packages/db/src/pool.js");
const {CommerceReads}=await load("packages/db/src/reads.js");
const {CommerceCommands}=await load("packages/db/src/commerce.js");
const {PgDurable}=await load("packages/db/src/durable.js");
const {Runner}=await load("apps/worker/src/runner.js");
const {canonicalMutation}=await load("packages/contracts/src/index.js");
const {createHash,randomUUID}=await import("node:crypto");
const pool=createPool(db.href);
const tenant="10000000-0000-4000-8000-000000000001",user="20000000-0000-4000-8000-000000000001",order="40000000-0000-4000-8000-000000000001",refund="60000000-0000-4000-8000-000000000001",op="70000000-0000-4000-8000-000000000001";
const actor={tenantId:tenant,actorId:user,roles:["operator"],requestId:"rollback-verification"};
try{
 const reads=new CommerceReads(pool),domain=new PgDurable(pool);
 const before=await reads.order(actor,order);
 if(before.status!=="PAID"||before.payment?.heldMinor!==3000||before.payment?.refundedMinor!==0)throw Error("Previous runtime could not read preserved uncertain refund");
 const r=(await pool.query("SELECT id,provider_key,params_hash,mutation,first_possible_submit_at FROM operations WHERE id=$1",[op])).rows[0];
 if(createHash("sha256").update(canonicalMutation(r.mutation)).digest("hex")!==r.params_hash)throw Error("Immutable hash mismatch");
 let mutations=0,readsCount=0;
 const observed={kind:"REFUND",account:"fixture",livemode:false,observedAt:new Date().toISOString(),expectedRevision:0,refundId:"re_restore",paymentIntentId:"pi_restore",operationId:op,amountMinor:3000,currency:"USD",status:"succeeded"};
 const provider={
  async createCheckout(){mutations++;throw Error("Unexpected checkout mutation");},async expireCheckout(){mutations++;throw Error("Unexpected expiry mutation");},async createRefund(){mutations++;throw Error("Unexpected refund mutation");},
  async retrieveCheckout(){return {kind:"AMBIGUOUS",code:"NOT_NEEDED"};},async retrievePayment(){return {kind:"AMBIGUOUS",code:"NOT_NEEDED"};},
  async retrieveRefund(_id,revision){readsCount++;return {kind:"OBSERVED",value:{...observed,expectedRevision:revision}};},
  async listRefunds(_id,_cursor,revision){readsCount++;return {kind:"OBSERVED",value:{items:[{...observed,expectedRevision:revision}],nextCursor:null}};},
  async findCheckoutByIntent(){return {kind:"OBSERVED",value:{items:[],nextCursor:null}};}
 };
 const j=(await pool.query("SELECT id FROM jobs WHERE operation_id=$1 AND kind='REFUND_RECONCILE'",[op])).rows[0];
 if(!j)throw Error("Missing preserved job");
 await new Runner(domain,provider).runOne(j.id);
 const after=await reads.order(actor,order);
 if(after.payment?.heldMinor!==0||after.payment?.refundedMinor!==3000||after.refunds.find(x=>x.id===refund)?.status!=="SUCCEEDED"||mutations!==0||readsCount<1)throw Error("Previous runtime recovery failed");
 const old=(await pool.query("SELECT provider_key,params_hash,first_possible_submit_at FROM operations WHERE id=$1",[op])).rows[0];
 if(old.provider_key!==r.provider_key||old.params_hash!==r.params_hash||old.first_possible_submit_at.toISOString()!==r.first_possible_submit_at.toISOString())throw Error("Rollback altered immutable operation");
 // Prove old command binary can create a new order after additive upgrade; no provider writes.
 const cmd=new CommerceCommands(pool,{account:"fixture",origin:"http://127.0.0.1:4173",paymentMethodConfiguration:"pmc_fixture"});
 const receipt=await cmd.createOrder(actor,randomUUID(),{skuId:before.sku.id,quantity:1});
 if((await reads.order(actor,receipt.resourceId)).status!=="DRAFT")throw Error("Old application write smoke failed");
 console.log("PREVIOUS_RUNTIME_ROLLBACK_VERIFIED=1; actual previous compiled runtime read/write; canonical simulated reconciliation of restored hold; 0 new provider mutations");
}finally{await pool.end();}
