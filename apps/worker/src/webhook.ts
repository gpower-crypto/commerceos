import Stripe from "stripe";
import { STRIPE_API_VERSION, StripeEventType, VerifiedEventHint, Id } from "../../../packages/contracts/src/index.js";
import type { WebhookInboxPort } from "../../../packages/contracts/src/index.js";
export async function ingestStripeWebhook(input:{raw:Buffer;signature:string;secret:string;account:string;stripe:Stripe;inbox:WebhookInboxPort}):Promise<{status:200|400|503}>{
 if(input.raw.length>256*1024)return {status:400};
 let event:Stripe.Event;
 try{event=input.stripe.webhooks.constructEvent(input.raw,input.signature,input.secret,300);}catch{return {status:400};}
 if(!event||event.livemode!==false||event.api_version!==STRIPE_API_VERSION||event.account||!Number.isSafeInteger(event.created)||!event.data?.object||typeof event.data.object!=="object")return {status:400};
 const created=new Date(event.created*1000);if(!Number.isFinite(created.getTime()))return {status:400};
 const type=StripeEventType.safeParse(event.type);if(!type.success)return {status:200};
 const o=event.data.object as unknown as Record<string,unknown>;
 const id=typeof o.id==="string"?o.id:"";
 const ref=(v:unknown,prefix:string)=>typeof v==="string"&&v.startsWith(prefix)?v:null;
 const meta=o.metadata as Record<string,unknown>|undefined;
 const hint=Id.safeParse(meta?.operationId);
 const parsed=VerifiedEventHint.safeParse({event:{schemaVersion:1,provider:"stripe",account:input.account,eventId:event.id,eventType:type.data,objectId:id,providerCreatedAt:created.toISOString(),receivedAt:new Date().toISOString(),livemode:false,status:"RECEIVED"},checkoutSessionId:ref(id,"cs_"),paymentIntentId:ref(id,"pi_")??ref(o.payment_intent,"pi_"),refundId:ref(id,"re_"),operationHint:hint.success?hint.data:null});
 if(!parsed.success)return {status:400};
 try{await input.inbox.ingestVerifiedEvent(parsed.data);return {status:200};}catch{return {status:503};}
}
