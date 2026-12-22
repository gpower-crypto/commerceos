// Local-only administrative discovery of a verified Google subject. Never provisions an account.
import * as oidc from "openid-client";
import {createServer} from "node:http";
const origin=process.env.APP_ORIGIN??"http://127.0.0.1:4173";
const parsed=new URL(origin);
if(parsed.origin!==origin||parsed.protocol!=="http:"||parsed.hostname!=="127.0.0.1"||!parsed.port)throw Error("Use explicit http://127.0.0.1:<port> origin");
if(!process.env.GOOGLE_CLIENT_ID||!process.env.GOOGLE_CLIENT_SECRET)throw Error("Local Google OAuth client configuration required");
const issuer="https://accounts.google.com";
const config=await oidc.discovery(new URL(issuer),process.env.GOOGLE_CLIENT_ID,process.env.GOOGLE_CLIENT_SECRET);
const verifier=oidc.randomPKCECodeVerifier(),state=oidc.randomState(),nonce=oidc.randomNonce();
const authorize=oidc.buildAuthorizationUrl(config,{redirect_uri:origin+"/auth/callback",scope:"openid profile",prompt:"select_account",code_challenge:await oidc.calculatePKCECodeChallenge(verifier),code_challenge_method:"S256",state,nonce});
let consumed=false;
const server=createServer(async(req,res)=>{
 res.setHeader("Cache-Control","no-store");res.setHeader("Referrer-Policy","no-referrer");
 const url=new URL(req.url??"/",origin);
 if(url.pathname!=="/auth/callback"||req.method!=="GET"){res.writeHead(404).end();return;}
 if(consumed||url.searchParams.get("state")!==state){res.writeHead(403).end("Invalid flow.");return;}
 consumed=true;
 try{
  const tokens=await oidc.authorizationCodeGrant(config,url,{pkceCodeVerifier:verifier,expectedState:state,expectedNonce:nonce,idTokenExpected:true});
  const claims=tokens.claims();if(!claims||claims.iss!==issuer||!claims.sub)throw Error("Invalid identity");
  console.log("Verified Google subject: "+claims.sub);
  res.writeHead(200,{"Content-Type":"text/plain"}).end("Identity verified. Copy only the subject from your local terminal. No user was created.");
 }catch{process.exitCode=1;res.writeHead(403).end("Identity verification failed.");}
 finally{clearTimeout(timeout);server.close();}
});
const timeout=setTimeout(()=>{console.error("Identity flow expired");process.exitCode=1;server.close();},5*60*1000);
server.listen(Number(parsed.port),"127.0.0.1",()=>{console.log("Open this URL in your local browser and select the intended test Google account:\n"+authorize.href);});
