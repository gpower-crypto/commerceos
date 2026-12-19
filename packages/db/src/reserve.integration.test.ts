import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ActorContext } from "../../contracts/src/index.js";
import { reserveStock } from "./reserve.js";
import { DomainError } from "../../domain/src/errors.js";
import { ids } from "../../../tests/fixtures/commerce.js";
import pg from "pg";
const url=process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("real PostgreSQL stock reservation — initial W1 slice",()=>{
 const pool=new pg.Pool({connectionString:url});
 const actor:ActorContext={tenantId:ids.tenant,actorId:ids.operator,roles:["operator"],requestId:"race"};
 beforeAll(async()=>{
  for(const f of ["001_orders_stock.sql","005_membership_lock.sql"])await pool.query(await readFile(new URL("../migrations/"+f,import.meta.url),"utf8"));
  await pool.query("INSERT INTO tenants VALUES($1,'Northstar'),($2,'Cedar')",[ids.tenant,ids.foreignTenant]);
  await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'fixture','alex','Alex'),($2,'fixture','sam','Sam')",[ids.operator,ids.finance]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator'),($1,$3,'finance'),($4,$2,'operator')",[ids.tenant,ids.operator,ids.finance,ids.foreignTenant]);
  await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'BAG-01','Field bag',10000)",[ids.tenant,ids.sku]);
  await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,ids.sku]);
  await pool.query("INSERT INTO orders(tenant_id,id,number,sku_id,quantity,unit_price_minor) VALUES($1,$2,'CO-1',$4,1,10000),($1,$3,'CO-2',$4,1,10000)",[ids.tenant,ids.order,ids.competingOrder,ids.sku]);
 });
 afterAll(async()=>{await pool.end();});
 it("allows one concurrent reservation; preserves stock, receipt and audit",async()=>{
  const keys=[randomUUID(),randomUUID()];const a=keys[0]!,b=keys[1]!;
  const results=await Promise.allSettled([reserveStock(pool,actor,ids.order,a),reserveStock(pool,actor,ids.competingOrder,b)]);
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  const loser=results.find(r=>r.status==="rejected");expect(loser?.reason).toBeInstanceOf(DomainError);expect(loser?.reason.code).toBe("STOCK_CONFLICT");
  const winner=results[0]?.status==="fulfilled"?{id:ids.order,key:a,result:results[0].value}:{id:ids.competingOrder,key:b,result:(results[1] as PromiseFulfilledResult<Awaited<ReturnType<typeof reserveStock>>>).value};
  expect(await reserveStock(pool,actor,winner.id,winner.key)).toEqual(winner.result);
  await expect(reserveStock(pool,actor,winner.id,winner.key,0)).rejects.toMatchObject({code:"IDEMPOTENCY_MISMATCH"});
  expect((await pool.query("SELECT reserved,on_hand FROM inventory")).rows).toEqual([{reserved:"1",on_hand:"1"}]);
  expect((await pool.query("SELECT count(*)::int AS n FROM reservations")).rows[0]?.n).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS n FROM activity")).rows[0]?.n).toBe(1);
 });
 it("checks current membership and foreign-resource access",async()=>{
  await expect(reserveStock(pool,{...actor,actorId:ids.finance},ids.order,randomUUID())).rejects.toMatchObject({code:"FORBIDDEN"});
  await expect(reserveStock(pool,{...actor,tenantId:ids.foreignTenant},ids.order,randomUUID())).rejects.toMatchObject({code:"NOT_FOUND"});
 });
 it("repeats a real locked last-unit race 25 times",async()=>{
  for(let round=0;round<25;round++){
   const sku=randomUUID(),first=randomUUID(),second=randomUUID();
   await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,$3,'Race item',10000)",[ids.tenant,sku,"RACE-"+round]);
   await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,sku]);
   await pool.query("INSERT INTO orders(tenant_id,id,number,sku_id,quantity,unit_price_minor) VALUES($1,$2,$5,$4,1,10000),($1,$3,$6,$4,1,10000)",[ids.tenant,first,second,sku,"RACE-A-"+round,"RACE-B-"+round]);
   const barrier=await pool.connect();let results:Promise<PromiseSettledResult<Awaited<ReturnType<typeof reserveStock>>>[]>|undefined;
   try{
    await barrier.query("BEGIN");await barrier.query("SELECT sku_id FROM inventory WHERE tenant_id=$1 AND sku_id=$2 FOR UPDATE",[ids.tenant,sku]);
    results=Promise.allSettled([reserveStock(pool,actor,first,randomUUID()),reserveStock(pool,actor,second,randomUUID())]);
    // Both actual PostgreSQL transactions must reach the blocked inventory row before release.
    let waiting=0;for(let attempt=0;attempt<100;attempt++){
     await barrier.query("SELECT pg_stat_clear_snapshot()");waiting=Number((await barrier.query("SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT on_hand,reserved,review_required FROM inventory%'")).rows[0]?.n??0);
     if(waiting>=2)break;await new Promise(resolve=>setTimeout(resolve,10));
    }
    expect(waiting).toBeGreaterThanOrEqual(2);
   }finally{await barrier.query("ROLLBACK");barrier.release();}
   const out=await results!;expect(out.filter(x=>x.status==="fulfilled")).toHaveLength(1);
   expect(out.find(x=>x.status==="rejected")?.reason).toMatchObject({code:"STOCK_CONFLICT"});
   const invariant=(await pool.query("SELECT i.on_hand,i.reserved,COALESCE(sum(r.quantity) FILTER (WHERE r.status IN ('ACTIVE','CLOSING')),0)::bigint AS held FROM inventory i LEFT JOIN reservations r ON r.tenant_id=i.tenant_id AND r.sku_id=i.sku_id WHERE i.tenant_id=$1 AND i.sku_id=$2 GROUP BY i.on_hand,i.reserved",[ids.tenant,sku])).rows[0];
   expect(invariant).toEqual({on_hand:"1",reserved:"1",held:"1"});
  }
 },60000);
});
