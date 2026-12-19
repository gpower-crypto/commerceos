import { createHash,randomUUID } from "node:crypto";
import type { Pool,PoolClient } from "pg";
import type { ActorContext,Receipt,Role,Mutation } from "../../contracts/src/index.js";
import { Id,canonicalMutation } from "../../contracts/src/index.js";
import { DomainError } from "../../domain/src/errors.js";
export type DB=PoolClient;
export const sha=(s:string)=>createHash("sha256").update(s,"utf8").digest("hex");
export async function tx<T>(pool:Pool,fn:(db:DB)=>Promise<T>):Promise<T>{
 for(let attempt=0;;attempt++){
  const db=await pool.connect();
  try{await db.query("BEGIN");const result=await fn(db);await db.query("COMMIT");return result;}
  catch(e){await db.query("ROLLBACK");if(attempt>=2||!(typeof e==="object"&&e!==null&&"code" in e&&["40P01","40001"].includes(String(e.code))))throw e;}
  finally{db.release();}
 }
}
export async function member(db:DB,a:ActorContext):Promise<Role[]>{
 Id.parse(a.actorId);Id.parse(a.tenantId);
 const q=await db.query<{role:Role}>("SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND m.user_id=$2 AND u.active FOR SHARE OF m,u",[a.tenantId,a.actorId]);
 if(!q.rowCount)throw new DomainError("NOT_FOUND");return q.rows.map(r=>r.role);
}
export function requireRole(roles:Role[],role:Role){if(!roles.includes(role))throw new DomainError("FORBIDDEN");}
export async function clock(db:DB){const r=await db.query<{now:Date}>("SELECT clock_timestamp() AS now");return r.rows[0]!.now;}
type StoredReceipt={request_hash:string;resource_id:string;operation_id:string|null;accepted_at:Date};
export async function command(db:DB,a:ActorContext,route:string,key:string,body:unknown,status:200|201|202|((result:{resourceId:string;operationId:string|null})=>200|201|202),run:()=>Promise<{resourceId:string;operationId:string|null}>):Promise<Receipt>{
 Id.parse(key);const hash=sha(JSON.stringify(body));
 // Serialize receipt identity before domain locks; no external IO inside transaction.
 await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify([a.tenantId,a.actorId,route,key])]);
 const prior=(await db.query<StoredReceipt>("SELECT request_hash,resource_id,operation_id,accepted_at FROM command_receipts WHERE tenant_id=$1 AND actor_id=$2 AND route=$3 AND key=$4",[a.tenantId,a.actorId,route,key])).rows[0];
 if(prior){if(prior.request_hash!==hash)throw new DomainError("IDEMPOTENCY_MISMATCH");return {resourceId:prior.resource_id,operationId:prior.operation_id,acceptedAt:prior.accepted_at.toISOString()};}
 const result=await run();const now=await clock(db);
 await db.query("INSERT INTO command_receipts(tenant_id,actor_id,route,key,request_hash,resource_id,operation_id,accepted_at,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",[a.tenantId,a.actorId,route,key,hash,result.resourceId,result.operationId,now,typeof status==="function"?status(result):status]);
 return {...result,acceptedAt:now.toISOString()};
}
export async function audit(db:DB,input:{tenantId:string;id:string;type:string;aggregate:"ORDER"|"REFUND"|"PAYMENT";actorId:string;kind:"USER"|"WORKER";correlation:string;from:string|null;to:string;amount?:number;summary?:string}){
 await db.query("INSERT INTO activity(tenant_id,id,aggregate_type,aggregate_id,type,actor_kind,actor_id,correlation_id,summary,data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",[input.tenantId,randomUUID(),input.aggregate,input.id,input.type,input.kind,input.actorId,input.correlation,input.summary??input.type.toLowerCase().replaceAll("_"," "),JSON.stringify({from:input.from,to:input.to,...(input.amount===undefined?{}:{amountMinor:input.amount,currency:"USD"})})]);
}
export async function enqueue(db:DB,tenantId:string|null,kind:string,targetId:string,operationId:string|null,correlation:string,dedupe:string,rearm=false):Promise<string>{
 const id=randomUUID();
 const q=await db.query<{id:string}>("INSERT INTO jobs(id,tenant_id,kind,target_id,operation_id,correlation_id,dedupe_key) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(dedupe_key) DO UPDATE SET state=CASE WHEN $8 AND jobs.state IN ('DONE','QUARANTINED') THEN 'QUEUED' ELSE jobs.state END,next_run_at=CASE WHEN $8 AND jobs.state IN ('DONE','QUARANTINED') THEN clock_timestamp() ELSE jobs.next_run_at END RETURNING id",[id,tenantId,kind,targetId,operationId,correlation,dedupe,rearm]);return q.rows[0]!.id;
}
export async function operation(db:DB,tenantId:string,paymentId:string,refundId:string|null,mutation:Mutation){
 const id=mutation.intent.operationId;const hash=sha(canonicalMutation(mutation));
 await db.query("INSERT INTO operations(tenant_id,id,payment_id,refund_id,kind,mutation,params_hash,provider_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[tenantId,id,paymentId,refundId,mutation.kind,JSON.stringify(mutation),hash,"cos:"+mutation.kind.toLowerCase()+":"+id]);return id;
}
