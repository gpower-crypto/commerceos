import {afterAll,beforeAll,describe,expect,it} from "vitest";
import express from "express";
import {readFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import type {Server} from "node:http";
import {testSessionIdentity} from "./identity.js";
import {createApp} from "./app.js";
import {createPool} from "../../../packages/db/src/pool.js";
import {CommerceCommands} from "../../../packages/db/src/commerce.js";
import {CommerceReads} from "../../../packages/db/src/reads.js";
import {ids} from "../../../tests/fixtures/commerce.js";
const url=process.env.TEST_DATABASE_URL;
const origin="http://127.0.0.1:4181",issuer="https://accounts.google.com";
describe.skipIf(!url)("real PostgreSQL session security (OIDC exchange simulated)",()=>{
 const schema="session_"+randomUUID().replaceAll("-","");
 const admin=createPool(url!),pool=createPool(url!,"-c search_path="+schema);
 let listener:Server,closeStore:()=>void;
 let exchanges=0;
 async function send(path:string,cookie?:string,method="GET",headers:Record<string,string>={},body?:unknown){
  return fetch(origin+path,{method,redirect:"manual",headers:{...(cookie?{cookie}:{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
 }
 const cookieOf=(r:Response)=>r.headers.get("set-cookie")?.split(";")[0]??"";
 async function start(){
  const r=await send("/auth/login");expect(r.status).toBe(302);const cookie=cookieOf(r);
  expect(r.headers.get("set-cookie")).toMatch(/HttpOnly/i);expect(r.headers.get("set-cookie")).toMatch(/SameSite=Lax/i);
  const state=new URL(r.headers.get("location")!).searchParams.get("state")!;
  expect(state.length).toBeGreaterThan(15);return {cookie,state};
 }
 async function login(code="operator"){
  const flow=await start(),r=await send("/auth/callback?state="+encodeURIComponent(flow.state)+"&code="+code,flow.cookie);
  expect(r.status).toBe(302);const cookie=cookieOf(r);expect(cookie).not.toBe(flow.cookie);expect(cookie).toMatch(/^cos.local.sid=/);
  const session=await send("/api/v1/session",cookie);expect(session.status).toBe(200);const data=await session.json();return {cookie,token:data.csrfToken as string};
 }
 beforeAll(async()=>{
  await admin.query("CREATE SCHEMA "+schema);
  for(const file of ["001_orders_stock.sql","002_payments_jobs.sql","003_read_indexes.sql","005_membership_lock.sql"])await pool.query(await readFile(new URL("../../../packages/db/migrations/"+file,import.meta.url),"utf8"));
  await pool.query("INSERT INTO tenants VALUES($1,'Northstar')",[ids.tenant]);
  await pool.query("INSERT INTO users(id,issuer,subject,display_name) VALUES($1,$2,'operator','Alex')",[ids.operator,issuer]);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator')",[ids.tenant,ids.operator]);
  await pool.query("INSERT INTO catalog_skus(tenant_id,id,code,name,unit_price_minor) VALUES($1,$2,'BAG-01','Bag',10000)",[ids.tenant,ids.sku]);
  await pool.query("INSERT INTO inventory(tenant_id,sku_id,on_hand) VALUES($1,$2,1)",[ids.tenant,ids.sku]);
  process.env.COMMERCEOS_TEST_AUTH="1";
  const auth=testSessionIdentity(pool,{origin,sessionSecret:randomUUID()+randomUUID(),secure:false},{
   async authorize(flow){expect(flow.nonce.length).toBeGreaterThan(15);expect(flow.verifier.length).toBeGreaterThanOrEqual(43);return "https://accounts.example.invalid/authorize?state="+encodeURIComponent(flow.state);},
   async exchange(callback,flow){exchanges++;expect(callback.searchParams.get("state")).toBe(flow.state);return {iss:issuer,sub:callback.searchParams.get("code")??""};}
  });closeStore=auth.close;
  const app=express();app.use(auth.router);app.use(createApp({origin,identity:auth.identity,commands:new CommerceCommands(pool,{origin,account:"fixture",paymentMethodConfiguration:"pmc_fixture"}),reads:new CommerceReads(pool)}));
  listener=app.listen(4181,"127.0.0.1");await new Promise<void>((resolve,reject)=>{listener.once("listening",resolve);listener.once("error",reject);});
 });
 afterAll(async()=>{if(listener)await new Promise<void>((resolve,reject)=>listener.close(e=>e?reject(e):resolve()));closeStore?.();await pool.end();await admin.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");await admin.end();delete process.env.COMMERCEOS_TEST_AUTH;});
 it("consumes callback once, rejects wrong state/unknown subjects and rotates session ID",async()=>{
  expect((await send("/api/v1/session")).status).toBe(401);
  const f=await start();const prior=exchanges;
  const results=await Promise.all([send("/auth/callback?state="+f.state+"&code=operator",f.cookie),send("/auth/callback?state="+f.state+"&code=operator",f.cookie)]);
  expect(results.map(r=>r.status).sort()).toEqual([302,403]);expect(exchanges-prior).toBe(1);
  const authenticated=cookieOf(results.find(r=>r.status===302)!);expect(authenticated).not.toBe(f.cookie);
  expect((await send("/api/v1/session",f.cookie)).status).toBe(401);
  expect((await send("/api/v1/session",authenticated)).status).toBe(200);
  const wrong=await start();expect((await send("/auth/callback?state=wrong&code=operator",wrong.cookie)).status).toBe(403);
  const unknown=await start();expect((await send("/auth/callback?state="+unknown.state+"&code=unknown",unknown.cookie)).status).toBe(403);
  const row=(await pool.query<{sess:Record<string,unknown>}>("SELECT sess FROM sessions WHERE sess->>'userId' IS NOT NULL LIMIT 1")).rows[0]!;
  expect(row.sess).not.toHaveProperty("login");expect(row.sess).not.toHaveProperty("access_token");expect(row.sess).not.toHaveProperty("id_token");
 });
 it("requires origin and CSRF; revalidates membership; invalidates logout and tampered cookies",async()=>{
  const {cookie,token}=await login();const route="/api/v1/tenants/"+ids.tenant+"/orders";
  const body={skuId:ids.sku,quantity:1},common={"content-type":"application/json","idempotency-key":randomUUID()};
  expect((await send(route,cookie,"POST",{...common,origin:"https://wrong.invalid","x-csrf-token":token},body)).status).toBe(403);
  expect((await send(route,cookie,"POST",{...common,origin,"x-csrf-token":"wrong"},body)).status).toBe(403);
  expect((await send(route,cookie,"POST",{...common,origin,"x-csrf-token":token},body)).status).toBe(201);
  expect((await send("/api/v1/session",cookie+"x")).status).toBe(401);
  await pool.query("DELETE FROM memberships WHERE tenant_id=$1 AND user_id=$2",[ids.tenant,ids.operator]);
  expect((await send(route,cookie)).status).toBe(404);
  await pool.query("INSERT INTO memberships VALUES($1,$2,'operator')",[ids.tenant,ids.operator]);
  const out=await send("/api/v1/session/logout",cookie,"POST",{origin,"x-csrf-token":token});expect(out.status).toBe(204);
  expect((await send("/api/v1/session",cookie)).status).toBe(401);
 });
 it("enforces idle and absolute expiry and account deactivation from current DB state",async()=>{
  const idle=await login();await pool.query("UPDATE sessions SET sess=jsonb_set(sess::jsonb,'{lastSeen}',to_jsonb($1::bigint))::json WHERE sess->>'userId'=$2",[Date.now()-31*60*1000,ids.operator]);
  expect((await send("/api/v1/session",idle.cookie)).status).toBe(401);
  const absolute=await login();await pool.query("UPDATE sessions SET sess=jsonb_set(sess::jsonb,'{issuedAt}',to_jsonb($1::bigint))::json WHERE sess->>'userId'=$2",[Date.now()-9*60*60*1000,ids.operator]);
  expect((await send("/api/v1/session",absolute.cookie)).status).toBe(401);
  const disabled=await login();await pool.query("UPDATE users SET active=false WHERE id=$1",[ids.operator]);expect((await send("/api/v1/session",disabled.cookie)).status).toBe(401);
 });
 it("sets a __Host secure cookie without Domain in the HTTPS-origin configuration",async()=>{
  const auth=testSessionIdentity(pool,{origin:"https://merchant.example.invalid",sessionSecret:randomUUID()+randomUUID(),secure:true},{
   async authorize(flow){return "https://accounts.example.invalid/authorize?state="+encodeURIComponent(flow.state);},
   async exchange(){return null;}
  });
  const app=express();app.set("trust proxy",1);app.use(auth.router);
  const server=app.listen(0,"127.0.0.1");await new Promise<void>((resolve,reject)=>{server.once("listening",resolve);server.once("error",reject);});
  try{
   const address=server.address();if(!address||typeof address==="string")throw Error("Missing port");
   // Emulate the trusted HTTPS terminator using local HTTP; no external TLS or Google calls.
   const response=await fetch("http://127.0.0.1:"+address.port+"/auth/login",{redirect:"manual",headers:{"x-forwarded-proto":"https"}});
   expect(response.status).toBe(302);const cookie=response.headers.get("set-cookie")??"";
   expect(cookie).toMatch(/^__Host-cos\.sid=/);expect(cookie).toMatch(/; Secure/i);expect(cookie).toMatch(/; HttpOnly/i);expect(cookie).toMatch(/; SameSite=Lax/i);expect(cookie).toMatch(/; Path=\//i);expect(cookie).not.toMatch(/; Domain=/i);
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));auth.close();}
 });
});
