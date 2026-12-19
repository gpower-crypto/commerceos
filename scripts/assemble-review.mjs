// Assemble only a local detached candidate. Never push or mutate remote branches.
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
function git(args){const r=spawnSync("git",args,{encoding:"utf8"});if(r.status!==0)throw Error("git "+args[0]+" failed: "+r.stderr);return r.stdout.trim();}
if(git(["status","--porcelain"]))throw Error("Use a clean checkout");
const workflow=readFileSync(".github/workflows/workstream-checkpoints.yml","utf8");
const assembly=workflow.split("Build previous verified application")[0];
const pins=[...assembly.matchAll(/^\s+git merge --no-edit ([0-9a-f]{40})$/gm)].map(m=>m[1]);
if(pins.length!==4)throw Error("Expected exact W1-W3 and W6 pins");
git(["switch","--detach"]);for(const sha of pins){git(["-c","user.name=Local review","-c","user.email=local-review@example.invalid","merge","--no-edit",sha]);}
console.log("Local candidate assembled: "+git(["rev-parse","HEAD"])+". Do not push this checkout.");
