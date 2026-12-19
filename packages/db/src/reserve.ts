import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ActorContext, Receipt } from "../../contracts/src/index.js";
import { Id, VersionedCommand } from "../../contracts/src/index.js";
import { DomainError } from "../../domain/src/errors.js";

type OrderRow={id:string;sku_id:string;quantity:number;status:string;version:string};
type InventoryRow={on_hand:string;reserved:string;review_required:boolean};
type ReceiptRow={request_hash:string;resource_id:string;operation_id:string|null;accepted_at:Date};
export async function reserveStock(pool:Pool,actor:ActorContext,orderId:string,key:string,expectedVersion?:number):Promise<Receipt>{
 Id.parse(actor.tenantId);Id.parse(actor.actorId);Id.parse(orderId);Id.parse(key);
 const body=VersionedCommand.parse(expectedVersion===undefined?{}:{expectedVersion});
 const route="POST /orders/"+orderId+"/reserve";
 const hash=createHash("sha256").update(JSON.stringify(body),"utf8").digest("hex");
 const db=await pool.connect();
 try {
  await db.query("BEGIN");
  // Query current membership, not caller-provided roles. Share lock prevents concurrent revocation during command.
  const membership=await db.query<{role:string}>("SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND m.user_id=$2 AND u.active FOR SHARE OF m,u",[actor.tenantId,actor.actorId]);
  if(!membership.rowCount)throw new DomainError("NOT_FOUND");
  const order=(await db.query<OrderRow>("SELECT id,sku_id,quantity,status,version FROM orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[actor.tenantId,orderId])).rows[0];
  if(!order)throw new DomainError("NOT_FOUND");
  if(!membership.rows.some(r=>r.role==="operator"))throw new DomainError("FORBIDDEN");
  // Order lock serializes same-resource receipt replay and protects transition.
  const prior=(await db.query<ReceiptRow>("SELECT request_hash,resource_id,operation_id,accepted_at FROM command_receipts WHERE tenant_id=$1 AND actor_id=$2 AND route=$3 AND key=$4",[actor.tenantId,actor.actorId,route,key])).rows[0];
  if(prior){if(prior.request_hash!==hash)throw new DomainError("IDEMPOTENCY_MISMATCH");await db.query("COMMIT");return receipt(prior);}
  if(order.status!=="DRAFT"||(expectedVersion!==undefined&&Number(order.version)!==expectedVersion))throw new DomainError("INVALID_TRANSITION",{currentVersion:Number(order.version)});
  const inv=(await db.query<InventoryRow>("SELECT on_hand,reserved,review_required FROM inventory WHERE tenant_id=$1 AND sku_id=$2 FOR UPDATE",[actor.tenantId,order.sku_id])).rows[0];
  if(!inv)throw new Error("Inventory missing");
  if(inv.review_required)throw new DomainError("INVENTORY_REVIEW_REQUIRED");
  const available=Number(inv.on_hand)-Number(inv.reserved);
  if(available<order.quantity)throw new DomainError("STOCK_CONFLICT",{skuId:order.sku_id,requested:order.quantity,available});
  await db.query("UPDATE inventory SET reserved=reserved+$3 WHERE tenant_id=$1 AND sku_id=$2",[actor.tenantId,order.sku_id,order.quantity]);
  await db.query("INSERT INTO reservations(tenant_id,id,order_id,sku_id,quantity,status,expires_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',clock_timestamp()+interval '30 minutes')",[actor.tenantId,randomUUID(),order.id,order.sku_id,order.quantity]);
  await db.query("UPDATE orders SET status='RESERVED',version=version+1,updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2",[actor.tenantId,order.id]);
  await recordActivity(db,actor,order.id);
  const row=(await db.query<ReceiptRow>("INSERT INTO command_receipts(tenant_id,actor_id,route,key,request_hash,resource_id,accepted_at,status) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),200) RETURNING request_hash,resource_id,operation_id,accepted_at",[actor.tenantId,actor.actorId,route,key,hash,order.id])).rows[0];
  if(!row)throw new Error("Receipt insert missing");
  await db.query("COMMIT");return receipt(row);
 }catch(e){await db.query("ROLLBACK");throw e;}finally{db.release();}
}
function receipt(row:ReceiptRow):Receipt{return {resourceId:row.resource_id,operationId:row.operation_id,acceptedAt:row.accepted_at.toISOString()};}
async function recordActivity(db:PoolClient,actor:ActorContext,id:string){
 await db.query("INSERT INTO activity(tenant_id,id,aggregate_type,aggregate_id,type,actor_kind,actor_id,correlation_id,summary,data) VALUES($1,$2,'ORDER',$3,'STOCK_RESERVED','USER',$4,$5,'Stock reserved',$6)",[actor.tenantId,randomUUID(),id,actor.actorId,actor.requestId,JSON.stringify({from:"DRAFT",to:"RESERVED"})]);
}
