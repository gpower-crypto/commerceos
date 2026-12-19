import {spawnSync} from "node:child_process";
const pnpm=process.platform==="win32"?"pnpm.cmd":"pnpm";
const env={...process.env,TEST_DATABASE_URL:"postgresql://commerceos_local:commerceos_local_only@127.0.0.1:55432/commerceos_test"};
function run(cmd,args){const r=spawnSync(cmd,args,{env,stdio:"inherit",shell:process.platform==="win32"&&cmd===pnpm});if(r.status!==0)process.exit(r.status??1);}
run(pnpm,["lint"]);run(pnpm,["typecheck"]);run(process.execPath,["scripts/local-build.mjs"]);run(pnpm,["exec","vitest","run","--no-file-parallelism"]);
if(process.argv.includes("--restore"))run(process.execPath,["scripts/verify-migration-restore.mjs"]);
run(pnpm,["--filter","@commerceos/worker","exec","node","scripts/verify-stripe.mjs"]);run(pnpm,["audit","--audit-level","moderate"]);
