import {spawn} from "node:child_process";
if(process.env.STRIPE_SANDBOX_SECRET_KEY||process.env.GOOGLE_CLIENT_SECRET||process.env.OPENAI_API_KEY)throw Error("Unset external credentials before local review");
const child=spawn(process.execPath,[".runtime/apps/api/src/review-local.js"],{stdio:"inherit",env:{...process.env,NODE_ENV:"test",COMMERCEOS_TEST_AUTH:"1",COMMERCEOS_LOCAL_REVIEW:"1",TEST_DATABASE_URL:"postgresql://commerceos_local:commerceos_local_only@127.0.0.1:55432/commerceos_test"}});
child.once("error",e=>{console.error(e.message);process.exitCode=1;});child.once("exit",code=>{process.exitCode=code??0;});
for(const signal of ["SIGINT","SIGTERM"])process.on(signal,()=>{if(!child.killed)child.kill(signal);});
