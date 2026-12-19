import express from "express";
import type {Request} from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import * as oidc from "openid-client";
import {randomBytes} from "node:crypto";
import type {IdentityProvider} from "./app.js";
import type {createPool} from "../../../packages/db/src/pool.js";

declare module "express-session" {
 interface SessionData { userId?:string;csrfToken?:string;issuedAt?:number;lastSeen?:number;login?:{state:string;nonce:string;verifier:string;createdAt:number}; }
}
const issuer="https://accounts.google.com";
const idleMs=30*60*1000,absoluteMs=8*60*60*1000;
type Login=NonNullable<session.SessionData["login"]>;
type Transport={authorize(flow:Login):Promise<string>;exchange(url:URL,flow:Login):Promise<{iss:string;sub:string}|null>};
type Config={origin:string;sessionSecret:string;secure:boolean};
const renew=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.regenerate(e=>e?reject(e):resolve()));
const save=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
const destroy=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.destroy(e=>e?reject(e):resolve()));
function sessionIdentity(pool:ReturnType<typeof createPool>,config:Config,transport:Transport){
 if(config.sessionSecret.length<32)throw Error("Session secret too short");
 const origin=new URL(config.origin);if(origin.origin!==config.origin)throw Error("Exact origin required");
 if(!config.secure&&(process.env.NODE_ENV==="production"||!["127.0.0.1","localhost"].includes(origin.hostname)))throw Error("Insecure sessions require local development");
 if(config.secure&&origin.protocol!=="https:")throw Error("Secure session requires HTTPS origin");
 const router=express.Router(),PgStore=connectPgSimple(session);
 const name=config.secure?"__Host-cos.sid":"cos.local.sid";
 const cookie={path:"/",httpOnly:true,secure:config.secure,sameSite:"lax" as const,maxAge:idleMs};
 const store=new PgStore({pool,tableName:"sessions",createTableIfMissing:false,pruneSessionInterval:60});
 router.use(session({name,secret:config.sessionSecret,store,resave:false,saveUninitialized:false,rolling:true,cookie}));
 router.use("/auth",(_req,res,next)=>{res.set({"Cache-Control":"no-store","Referrer-Policy":"no-referrer"});next();});
 router.get("/auth/login",async(req,res)=>{
  await renew(req);
  const verifier=oidc.randomPKCECodeVerifier(),state=oidc.randomState(),nonce=oidc.randomNonce();
  const flow={verifier,state,nonce,createdAt:Date.now()};
  req.session.login=flow;await save(req);
  res.redirect(await transport.authorize(flow));
 });
 router.get("/auth/callback",async(req,res)=>{
  try{
   const url=new URL(req.originalUrl,config.origin),state=url.searchParams.get("state");
   // Atomically consume the persisted flow, not the stale request copy. Concurrent callback replay cannot win twice.
   const q=await pool.query<{login:Login}>(`WITH consumed AS (DELETE FROM sessions WHERE sid=$1 AND expire>clock_timestamp() AND sess->'login'->>'state'=$2 RETURNING sess->'login' AS login) SELECT login FROM consumed`,[req.sessionID,state]);
   const flow=q.rows[0]?.login;
   if(!flow||Date.now()-flow.createdAt>10*60*1000)throw Error("Invalid or expired login flow");
   const claims=await transport.exchange(url,flow);
   if(!claims||claims.iss!==issuer||!claims.sub)throw Error("Invalid identity");
   const user=(await pool.query<{id:string}>("SELECT id FROM users WHERE issuer=$1 AND subject=$2 AND active",[claims.iss,claims.sub])).rows[0];
   if(!user)throw Error("Unknown user");
   await renew(req);req.session.userId=user.id;req.session.csrfToken=randomBytes(32).toString("hex");req.session.issuedAt=Date.now();req.session.lastSeen=Date.now();await save(req);res.redirect("/");
  }catch{await destroy(req);res.clearCookie(name,{path:"/",httpOnly:true,secure:config.secure,sameSite:"lax"});res.status(403).send("Sign-in not permitted.");}
 });
 const identity:IdentityProvider={
  async resolve(req){
   // Authenticate against the current persisted row. Ordinary requests do not modify req.session,
   // so an overlapping request cannot resurrect a deleted session by saving an old copy.
   if(!req.session?.userId)return null;
   const now=Date.now();
   const q=await pool.query<{user_id:string;csrf_token:string}>(`UPDATE sessions s SET sess=jsonb_set(s.sess::jsonb,'{lastSeen}',to_jsonb($2::bigint))::json
    WHERE s.sid=$1 AND s.expire>clock_timestamp()
     AND (s.sess->>'issuedAt')::bigint>$3 AND (s.sess->>'lastSeen')::bigint>$4
     AND EXISTS(SELECT 1 FROM users u WHERE u.id::text=s.sess->>'userId' AND u.active)
    RETURNING s.sess->>'userId' AS user_id,s.sess->>'csrfToken' AS csrf_token`,[req.sessionID,now,now-absoluteMs,now-idleMs]);
   const row=q.rows[0];
   if(!row?.csrf_token){await destroy(req);return null;}
   return {userId:row.user_id,csrfToken:row.csrf_token};
  },
  async logout(req,res){await destroy(req);res.clearCookie(name,{path:"/",httpOnly:true,secure:config.secure,sameSite:"lax"});}
 };
 return {router,identity,close:()=>store.close()};
}
export async function googleIdentity(pool:ReturnType<typeof createPool>,config:Config&{clientId:string;clientSecret:string}){
 const oidcConfig=await oidc.discovery(new URL(issuer),config.clientId,config.clientSecret);
 return sessionIdentity(pool,config,{
  async authorize(flow){return oidc.buildAuthorizationUrl(oidcConfig,{redirect_uri:config.origin+"/auth/callback",scope:"openid profile",code_challenge:await oidc.calculatePKCECodeChallenge(flow.verifier),code_challenge_method:"S256",state:flow.state,nonce:flow.nonce}).href;},
  async exchange(url,flow){const tokens=await oidc.authorizationCodeGrant(oidcConfig,url,{pkceCodeVerifier:flow.verifier,expectedState:flow.state,expectedNonce:flow.nonce,idTokenExpected:true});const claims=tokens.claims();return claims?{iss:claims.iss,sub:claims.sub}:null;}
 });
}
// Only the external OIDC transport is replaced for local integration tests. Cookie/store/lifecycle are real.
export function testSessionIdentity(pool:ReturnType<typeof createPool>,config:Config,transport:Transport){
 if(process.env.NODE_ENV!=="test"||process.env.COMMERCEOS_TEST_AUTH!=="1")throw Error("Test session transport disabled");
 return sessionIdentity(pool,config,transport);
}
