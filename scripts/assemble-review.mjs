// Compatibility command for earlier handoffs. The consolidated checkout needs no merges.
import {spawnSync} from "node:child_process";
import {existsSync} from "node:fs";
const required=["apps/api/src/server.ts","apps/api/src/review-local.ts","apps/worker/src/runner.ts","apps/web/src/live.tsx","apps/web/src/ai-panel.tsx","packages/db/migrations/006_ai_proposals.sql"];
if(required.some(p=>!existsSync(p)))throw Error("Incomplete checkout: use review/local-acceptance or an owner-approved descendant.");
const r=spawnSync("git",["rev-parse","HEAD"],{encoding:"utf8"});if(r.status!==0)throw Error("Cannot determine source revision");
console.log("Consolidated source "+r.stdout.trim()+"; no assembly or branch changes needed.");
