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
  await pool.query(await readFile(new URL("../migrations/001_orders_stock.sql",import.meta.url),"utf8"));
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
});
