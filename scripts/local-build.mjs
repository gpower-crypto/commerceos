import {spawnSync} from "node:child_process";
import {mkdirSync,rmSync,symlinkSync,existsSync} from "node:fs";
import {resolve} from "node:path";
const pnpm=process.platform==="win32"?"pnpm.cmd":"pnpm";
function run(args){const result=spawnSync(pnpm,args,{stdio:"inherit",shell:process.platform==="win32"});if(result.status!==0)process.exit(result.status??1);}
rmSync(".runtime",{recursive:true,force:true});
run(["exec","tsc","-p","tsconfig.runtime.json"]);
for(const workspace of ["apps/api","apps/worker","packages/db","packages/domain","packages/contracts"]){
 const source=resolve(workspace,"node_modules"),target=resolve(".runtime",workspace,"node_modules");if(!existsSync(source))continue;
 mkdirSync(resolve(".runtime",workspace),{recursive:true});symlinkSync(source,target,process.platform==="win32"?"junction":"dir");
}
run(["--filter","@commerceos/web","exec","vite","build"]);
console.log("Local runtime built. Configure sandbox and OIDC environment before starting; no hosted resources created.");
