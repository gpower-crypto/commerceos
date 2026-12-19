import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import Stripe from "stripe";
import { STRIPE_SDK_VERSION, STRIPE_API_VERSION } from "@commerceos/contracts";

const require=createRequire(import.meta.url);
let dir=dirname(require.resolve("stripe"));
let installed;
for (;;) {
 const candidate=join(dir,"package.json");
 if(existsSync(candidate)){
  const pkg=JSON.parse(readFileSync(candidate,"utf8"));
  if(pkg.name==="stripe"){installed=pkg.version;break;}
 }
 const parent=dirname(dir);if(parent===dir)break;dir=parent;
}
assert.equal(installed,STRIPE_SDK_VERSION);
assert.equal(Stripe.API_VERSION,STRIPE_API_VERSION);
// Construction only: no requests or real credentials. Explicit version and no automatic retries.
const stripe=new Stripe("sk_test_fixture_not_a_real_key",{apiVersion:STRIPE_API_VERSION,maxNetworkRetries:0});
const payload=JSON.stringify({id:"evt_fixture",object:"event",type:"refund.updated",api_version:STRIPE_API_VERSION,livemode:false,data:{object:{id:"re_fixture",object:"refund",amount:3000,currency:"usd",status:"succeeded"}}});
const secret="whsec_fixture_not_a_real_secret";
const header=stripe.webhooks.generateTestHeaderString({payload,secret});
const event=stripe.webhooks.constructEvent(payload,header,secret);
assert.equal(event.id,"evt_fixture");
assert.equal(event.api_version,STRIPE_API_VERSION);
assert.throws(()=>stripe.webhooks.constructEvent(payload.replace('"amount":3000','"amount":3001'),header,secret));
console.log("STRIPE_SDK_VERSION="+installed);
console.log("STRIPE_API_VERSION="+Stripe.API_VERSION);
console.log("Stripe SDK synthetic signature and altered-body rejection passed; no network call.");
