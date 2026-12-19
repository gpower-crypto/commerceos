import express from "express";
import type {Request,Response} from "express";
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
const renew=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.regenerate(e=>e?reject(e):resolve()));
const save=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
const destroy=(req:Request)=>new Promise<void>((resolve,reject)=>req.session.destroy(e=>e?reject(e):resolve()));
export async function googleIdentity(pool:ReturnType<typeof createPool>,config:{origin:string;clientId:string;clientSecret:string;sessionSecret:string;secure:boolean}){
 if(config.sessionSecret.length<32)throw Error("Session secret too short");
 const origin=new URL(config.origin);if(origin.origin!==config.origin)throw Error("Exact origin required");
 if(!config.secure&&(process.env.NODE_ENV==="production"||!["127.0.0.1","localhost"].includes(origin.hostname)))throw Error("Insecure sessions require local development");
 const oidcConfig=await oidc.discovery(new URL(issuer),config.clientId,config.clientSecret);
 const router=express.Router(),PgStore=connectPgSimple(session);
 const name=config.secure?"__Host-cos.sid":"cos.local.sid";
 const cookie={path:"/",httpOnly:true,secure:config.secure,sameSite:"lax" as const,maxAge:idleMs};
 router.use(session({name,secret:config.sessionSecret,store:new PgStore({pool,tableName:"sessions",createTableIfMissing:false}),resave:false,saveUninitialized:false,rolling:true,cookie}));
 router.get("/auth/login",async(req,res)=>{
  await renew(req);
  const verifier=oidc.randomPKCECodeVerifier(),state=oidc.randomState(),nonce=oidc.randomNonce();
  req.session.login={verifier,state,nonce,createdAt:Date.now()};await save(req);
  const url=oidc.buildAuthorizationUrl(oidcConfig,{redirect_uri:config.origin+"/auth/callback",scope:"openid profile",code_challenge:await oidc.calculatePKCECodeChallenge(verifier),code_challenge_method:"S256",state,nonce});
  res.redirect(url.href);
 });
 router.get("/auth/callback",async(req,res)=>{
  const flow=req.session.login;
  delete req.session.login;await save(req);
  try{
   if(!flow||Date.now()-flow.createdAt>10*60*1000)throw Error("Expired login flow");
   const tokens=await oidc.authorizationCodeGrant(oidcConfig,new URL(req.originalUrl,config.origin),{pkceCodeVerifier:flow.verifier,expectedState:flow.state,expectedNonce:flow.nonce,idTokenExpected:true});
   const claims=tokens.claims();
   if(!claims||claims.iss!==issuer||!claims.sub)throw Error("Invalid identity");
   const user=(await pool.query<{id:string}>("SELECT id FROM users WHERE issuer=$1 AND subject=$2 AND active",[claims.iss,claims.sub])).rows[0];
   if(!user)throw Error("Unknown user");
   await renew(req);req.session.userId=user.id;req.session.csrfToken=randomBytes(32).toString("hex");req.session.issuedAt=Date.now();req.session.lastSeen=Date.now();await save(req);res.redirect("/");
  }catch{await destroy(req);res.clearCookie(name,{path:"/",httpOnly:true,secure:config.secure,sameSite:"lax"});res.status(403).send("Sign-in not permitted.");}
 });
 const identity:IdentityProvider={
  async resolve(req){
   const s=req.session,now=Date.now();
   if(!s?.userId||!s.csrfToken||!s.issuedAt||!s.lastSeen)return null;
   if(now-s.lastSeen>=idleMs||now-s.issuedAt>=absoluteMs){await destroy(req);return null;}
   if(!(await pool.query("SELECT id FROM users WHERE id=$1 AND active",[s.userId])).rowCount){await destroy(req);return null;}
   s.lastSeen=now;return {userId:s.userId,csrfToken:s.csrfToken};
  },
  async logout(req,res){await destroy(req);res.clearCookie(name,{path:"/",httpOnly:true,secure:config.secure,sameSite:"lax"});}
 };
 return {router,identity};
}
