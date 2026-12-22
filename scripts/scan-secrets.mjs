// High-confidence repository and built-browser secret scan; not a general DLP certification.
import {spawnSync} from "node:child_process";
import {readFileSync,readdirSync,statSync} from "node:fs";
import {join} from "node:path";
const tracked=spawnSync("git",["ls-files","-z"],{encoding:"utf8"});if(tracked.status!==0)throw Error("Cannot enumerate repository");
const files=tracked.stdout.split("\0").filter(Boolean).filter(f=>!f.endsWith(".png")&&!f.endsWith(".zip"));
function walk(dir){for(const f of readdirSync(dir)){const p=join(dir,f);if(statSync(p).isDirectory())walk(p);else files.push(p);}}
walk("apps/web/dist");
const patterns=[/(?:sk_live_|rk_live_|sk_test_|rk_test_|whsec_)[A-Za-z0-9]{24,}/g,/GOCSPX-[A-Za-z0-9_-]{20,}/g,/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,/gh[pousr]_[A-Za-z0-9]{30,}/g];
const hits=new Set();
for(const file of files){const text=readFileSync(file,"utf8");for(const p of patterns){p.lastIndex=0;if(p.test(text))hits.add(file);}}
if(hits.size){console.error("Potential credential material in: "+[...hits].join(", "));process.exitCode=1;}else console.log("SECRET_PATTERN_SCAN=PASS; tracked source and built browser bundle; no values logged");
