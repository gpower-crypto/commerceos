import { createHmac } from "node:crypto";
import { ids } from "./commerce.js";
// Synthetic, test-only secret. Never accepted as a production endpoint secret.
export const fixtureSecret="whsec_fixture_not_a_real_secret";
export const fixtureEpoch=1797674400;
export const rawRefundEvent=JSON.stringify({id:"evt_fixture",object:"event",type:"refund.updated",created:fixtureEpoch,livemode:false,data:{object:{id:"re_fixture",object:"refund",payment_intent:"pi_fixture",amount:3000,currency:"usd",status:"succeeded",metadata:{operationId:ids.operation}}}});
export function signFixture(raw:string, timestamp=fixtureEpoch):string {
 return "t="+timestamp+",v1="+createHmac("sha256",fixtureSecret).update(timestamp+"."+raw,"utf8").digest("hex");
}
export const signedRefundFixture={raw:rawRefundEvent,signature:signFixture(rawRefundEvent)};
export const alteredRefundFixture={raw:rawRefundEvent.replace('"amount":3000','"amount":3001'),signature:signedRefundFixture.signature};
