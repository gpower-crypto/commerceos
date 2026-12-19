import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import type {Server} from "node:http";
import {createApp,testIdentity} from "./app.js";
import {createPool} from "../../../packages/db/src/pool.js";
import {CommerceCommands} from "../../../packages/db/src/commerce.js";
import {CommerceReads} from "../../../packages/db/src/reads.js";
import {reserveStock} from "../../../packages/db/src/reserve.js";
import {ids} from "../../../tests/fixtures/commerce.js";
const url=process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("tenant endpoint matrix and HTTP security — actual PostgreSQL",()=>{
 const schema="security_"+randomUUID().replaceAll("-","");
 const admin=createPool(url!),pool=createPool(url!,"-c search_path="+schema);
 const origin="http://127.0.0.1:4182",secret=randomUUID();
 const prefix="/api/v1/tenants/"+ids.tenant,foreign="/api/v1/tenants/"+ids.foreignTenant;
 const foreignOrder=randomUUID(),foreignRefund=randomUUID(),foreignOp=randomUUID(),foreignPayment=randomUUID(),foreignSku=randomUUID();
 let server:Server,token:string,foreignToken:string;
 const auth=(user:string)=>({"x-test-user":user,"x-test-secret":secret});
 async function call(path:string,method="GET",body?:unknown,user:string=ids.operator,key=randomUUID()){
  const res=await fetch(origin+path,{method,headers:{...auth(user),...(method==="POST"?{"content-type":"application/json",origin,"idempotency-key":key,"x-csrf-token":user===ids.foreignUser?foreignToken:token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:res.status,body:await res.json(),headers:res.headers};
 }
 beforeAll(async()=>{
  await admin.query("CREATE SCHEMA "+schema);
  for(const f of ["001_orders_stock.sql","002_payments_jobs.sql","003_read_indexes.sql","004_audit_integrity.sql","005_membership_lock.sql"])await pool.query(await readFile(new URL("../../../packages/db/migrations/"+f,import.meta.url),"utf8"));
  await pool.query("INSERT INTO tenants VALUES($1,'Northstar'),($2,'Cedar')",[ids.tenant,ids.foreignTenant]);
  await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,'test','a','Alex'),($2,'test','b','Jordan')",[ids.operator,ids.foreignUser]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator'),($1,$2,'finance'),($3,$4,'operator'),($3,$4,'finance')",[ids.tenant,ids.operator,ids.foreignTenant,ids.foreignUser]);
  await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'CED-SECRET','Foreign product',10000)",[ids.foreignTenant,foreignSku]);
  await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.foreignTenant,foreignSku]);
  await pool.query("INSERT INTO orders(tenant_id,id,number,sku_id,quantity,unit_price_minor,status) VALUES($1,$2,'CED-PRIVATE',$3,1,10000,'PAID')",[ids.foreignTenant,foreignOrder,foreignSku]);
  await pool.query("INSERT INTO payments(tenant_id,id,order_id,amount_minor,status,account,captured_minor,held_minor,payment_intent_id) VALUES($1,$2,$3,10000,'SUCCEEDED','fixture',10000,1000,'pi_foreign')",[ids.foreignTenant,foreignPayment,foreignOrder]);
  await pool.query("INSERT INTO refunds(tenant_id,id,payment_id,amount_minor,reason,note,status,requester_id,fingerprint,expires_at,account) VALUES($1,$2,$3,1000,'OTHER','Foreign private note','REQUESTED',$4,$5,clock_timestamp()+interval '24 hours','fixture')",[ids.foreignTenant,foreignRefund,foreignPayment,ids.foreignUser,"sha256:"+"a".repeat(64)]);
  await pool.query("INSERT INTO operations(tenant_id,id,payment_id,kind) VALUES($1,$2,$3,'PAYMENT_RECONCILE')",[ids.foreignTenant,foreignOp,foreignPayment]);
  process.env.COMMERCEOS_TEST_AUTH="1";
  const app=createApp({origin,identity:testIdentity(new Set([ids.operator,ids.foreignUser]),secret),commands:new CommerceCommands(pool,{origin,account:"fixture",paymentMethodConfiguration:"pmc_fixture"}),reads:new CommerceReads(pool),mutationLimit:40});
  server=app.listen(4182,"127.0.0.1");await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
  token=(await call("/api/v1/session")).body.csrfToken;foreignToken=(await call("/api/v1/session","GET",undefined,ids.foreignUser)).body.csrfToken;
 });
 afterAll(async()=>{if(server)await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await pool.end();await admin.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");await admin.end();delete process.env.COMMERCEOS_TEST_AUTH;});
 it("denies every resource read and mutation across both guessed tenant and resource boundaries",async()=>{
  const snapshot=async()=>JSON.stringify((await pool.query("SELECT (SELECT count(*) FROM orders) AS orders,(SELECT count(*) FROM refunds) AS refunds,(SELECT count(*) FROM jobs) AS jobs,(SELECT count(*) FROM command_receipts) AS receipts,(SELECT count(*) FROM activity) AS activity,(SELECT held_minor FROM payments WHERE id=$1) AS held",[foreignPayment])).rows);
  const before=await snapshot(),missing=randomUUID();
  const absent=await call(prefix+"/orders/"+missing);expect(absent.status).toBe(404);
  const scrub=(x:{status:number;body:{error:Record<string,unknown>}})=>({status:x.status,code:x.body.error.code,message:x.body.error.message,retryable:x.body.error.retryable});
  for(const suffix of ["/orders/"+foreignOrder,"/orders/"+foreignOrder+"/activity","/refunds/"+foreignRefund,"/operations/"+foreignOp]){
   const res=await call(prefix+suffix);expect(scrub(res)).toEqual(scrub(absent));
  }
  for(const suffix of ["/orders","/inventory","/refunds","/orders/"+foreignOrder,"/orders/"+foreignOrder+"/activity","/refunds/"+foreignRefund,"/operations/"+foreignOp]){
   const res=await call(foreign+suffix);expect(scrub(res)).toEqual(scrub(absent));
  }
  const mutations:[string,unknown][]=[
   ["/orders",{skuId:foreignSku,quantity:1}],["/orders/"+foreignOrder+"/reserve",{}],["/orders/"+foreignOrder+"/cancel",{}],["/orders/"+foreignOrder+"/checkout",{}],["/orders/"+foreignOrder+"/refunds",{amountMinor:1000,reason:"OTHER",note:"test"}],["/orders/"+foreignOrder+"/reconcile",{}],
   ["/refunds/"+foreignRefund+"/approve",{fingerprint:"sha256:"+"a".repeat(64)}],["/refunds/"+foreignRefund+"/reject",{fingerprint:"sha256:"+"a".repeat(64),comment:"test"}],["/refunds/"+foreignRefund+"/withdraw",{}]
  ];
  for(const [suffix,body] of mutations){expect(scrub(await call(prefix+suffix,"POST",body))).toEqual(scrub(absent));expect(scrub(await call(foreign+suffix,"POST",body))).toEqual(scrub(absent));}
  expect(await snapshot()).toBe(before);
  const own=await call(foreign+"/orders/"+foreignOrder,"GET",undefined,ids.foreignUser);expect(own.status).toBe(200);
 });
 it("rejects malformed IDs, invalid JSON and oversized bodies and bounds authenticated mutations",async()=>{
  expect((await call(prefix+"/orders/not-a-uuid")).body.error.code).toBe("INVALID_ID");
  const headers={...auth(ids.operator),"content-type":"application/json",origin,"idempotency-key":randomUUID(),"x-csrf-token":token};
  const malformed=await fetch(origin+prefix+"/orders",{method:"POST",headers,body:"{"});expect(malformed.status).toBe(400);expect((await malformed.json()).error.code).toBe("MALFORMED_JSON");
  const large=await fetch(origin+prefix+"/orders",{method:"POST",headers,body:JSON.stringify({x:"a".repeat(35000)})});expect(large.status).toBe(422);expect((await large.json()).error.code).toBe("VALIDATION_ERROR");
  let limited=false;for(let i=0;i<45;i++){const res=await call(prefix+"/orders","POST",{skuId:foreignSku,quantity:1});if(res.status===429){expect(res.headers.get("retry-after")).toBe("60");limited=true;break;}expect(res.status).toBe(404);}expect(limited).toBe(true);
  const read=await call(prefix+"/orders");expect(read.status).toBe(200);expect(read.body.items).toEqual([]);expect(read.headers.get("cache-control")).toBe("no-store");
 });
 it("runs domain commands under a non-owner role without identity or audit rewrite privileges",async()=>{
  const role="cos_runtime_"+randomUUID().replaceAll("-","").slice(0,12),sku=randomUUID();
  await admin.query("CREATE ROLE "+role+" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS");
  let restricted:ReturnType<typeof createPool>|undefined;
  try{
   await pool.query("GRANT USAGE ON SCHEMA "+schema+" TO "+role);
   await pool.query("GRANT SELECT ON tenants,users,memberships,catalog_skus TO "+role);
   await pool.query("GRANT SELECT,UPDATE ON inventory TO "+role);
   await pool.query("GRANT SELECT,INSERT,UPDATE ON orders,reservations,payments,refunds,operations,jobs,webhook_inbox TO "+role);
   await pool.query("GRANT SELECT,INSERT ON command_receipts,activity TO "+role);
   await pool.query("GRANT SELECT,INSERT,UPDATE,DELETE ON sessions TO "+role);
   await pool.query("GRANT EXECUTE ON FUNCTION lock_active_membership(uuid,uuid) TO "+role);
   await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'LOCAL','Local bag',10000)",[ids.tenant,sku]);
   await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,sku]);
   restricted=createPool(url!,"-c search_path="+schema+" -c role="+role);
   const a={tenantId:ids.tenant,actorId:ids.operator,roles:["operator" as const],requestId:"role-test"};
   const c=new CommerceCommands(restricted,{origin,account:"fixture",paymentMethodConfiguration:"pmc_fixture"});
   const created=await c.createOrder(a,randomUUID(),{skuId:sku,quantity:1});
   await reserveStock(restricted,a,created.resourceId,randomUUID());
   expect((await new CommerceReads(restricted).order(a,created.resourceId)).status).toBe("RESERVED");
   await expect(restricted.query("UPDATE memberships SET role='finance' WHERE tenant_id=$1",[ids.tenant])).rejects.toMatchObject({code:"42501"});
   await expect(restricted.query("UPDATE users SET active=false WHERE id=$1",[ids.operator])).rejects.toMatchObject({code:"42501"});
   await expect(restricted.query("DELETE FROM activity WHERE aggregate_id=$1",[created.resourceId])).rejects.toMatchObject({code:"42501"});
   await expect(restricted.query("UPDATE activity SET summary='tampered' WHERE aggregate_id=$1",[created.resourceId])).rejects.toMatchObject({code:"42501"});
   await expect(restricted.query("CREATE TABLE prohibited(id int)")).rejects.toMatchObject({code:"42501"});
  }finally{await restricted?.end();await admin.query("DROP OWNED BY "+role);await admin.query("DROP ROLE "+role);}
 });
});
