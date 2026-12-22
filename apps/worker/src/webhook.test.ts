import { describe,expect,it,vi } from "vitest";
import { sandboxStripe } from "./stripe-provider.js";
import { ingestStripeWebhook } from "./webhook.js";
import { STRIPE_API_VERSION } from "../../../packages/contracts/src/index.js";
describe("Stripe SDK webhook boundary (no network)",()=>{
 const stripe=sandboxStripe("sk_test_fixture_not_real"),secret="whsec_fixture";
 const raw=Buffer.from(JSON.stringify({id:"evt_fixture",object:"event",type:"refund.updated",api_version:STRIPE_API_VERSION,created:Math.floor(Date.now()/1000),livemode:false,data:{object:{id:"re_fixture",payment_intent:"pi_fixture"}}}));
 const signature=stripe.webhooks.generateTestHeaderString({payload:raw.toString(),secret});
 const input={stripe,secret,raw,signature,account:"sandbox-config-1"};
 it("calls durable inbox only after signature verification, and returns 503 on DB failure",async()=>{
  const ingestVerifiedEvent=vi.fn().mockResolvedValue({kind:"STORED",inboxId:"inbox",jobId:"job"});
  expect(await ingestStripeWebhook({...input,inbox:{ingestVerifiedEvent}})).toEqual({status:200});expect(ingestVerifiedEvent).toHaveBeenCalledTimes(1);
  expect(await ingestStripeWebhook({...input,raw:Buffer.from(raw.toString().replace("re_fixture","re_tampered")),inbox:{ingestVerifiedEvent}})).toEqual({status:400});expect(ingestVerifiedEvent).toHaveBeenCalledTimes(1);
  ingestVerifiedEvent.mockRejectedValueOnce(Error("DB unavailable"));
  expect(await ingestStripeWebhook({...input,inbox:{ingestVerifiedEvent}})).toEqual({status:503});
 });
 it("rejects live keys",()=>expect(()=>sandboxStripe("sk_live_fixture")).toThrow());
});
