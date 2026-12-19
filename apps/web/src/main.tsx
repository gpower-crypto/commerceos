import React,{useState,useRef,useEffect} from "react";
import {createRoot} from "react-dom/client";
import * as Dialog from "@radix-ui/react-dialog";
import {orders} from "../../../tests/fixtures/commerce.js";
import {orderByRole,foreignOrder,sessions} from "../../../tests/fixtures/operator.js";
import type {OrderDetail,Refund} from "../../../packages/contracts/src/index.js";
import "./styles.css";

type Persona="operator"|"finance"|"viewer"|"foreign";
type Scenario=keyof typeof orders;
const money=(n:number)=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(n/100);
const label=(s:string)=>s.toLowerCase().replaceAll("_"," ").replace(/^./,c=>c.toUpperCase());
const date=(s:string|null)=>s?new Intl.DateTimeFormat("en-GB",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit",timeZone:"UTC"}).format(new Date(s))+" UTC":"—";
const states:Scenario[]=["draft","conflict","reserved","starting","awaiting","verifying","paid","requested","approved","submitting","pending","unknown","succeeded","failed","rejected","withdrawn","refundExpired","expired","canceled","review"];
const refundProgress:Partial<Record<Refund["status"],string>>={REQUESTED:"Awaiting independent finance approval. No money has moved.",APPROVED:"Approved and queued for submission. Funds remain held.",SUBMITTING:"Sending the approved refund to Stripe.",PENDING:"Stripe has not confirmed the final outcome.",UNKNOWN:"We cannot yet confirm whether Stripe received the refund. Do not retry.",SUCCEEDED:"Stripe confirmed the refund.",FAILED:"Refund failed definitively. The hold has been released.",REJECTED:"Finance rejected this request.",WITHDRAWN:"The operator withdrew this request.",EXPIRED:"Approval expired before submission.",CANCELED:"Request canceled before submission."};
function Status({value}:{value:string}){const tone=["PAID","SUCCEEDED","COMMITTED"].includes(value)?"good":["UNKNOWN","VERIFYING","PENDING","REQUESTED","CLOSING","STARTING","AWAITING_PAYMENT","SUBMITTING","APPROVED","ACTIVE"].includes(value)?"wait":["FAILED","REJECTED","REVIEW_REQUIRED"].includes(value)?"bad":"neutral";return <span className={"status "+tone}><span aria-hidden="true" className="dot"/>{label(value)}</span>}
function Panel({title,children,aside}:{title:string;children:React.ReactNode;aside?:React.ReactNode}){return <section className="panel"><header className="panel-head"><h2>{title}</h2>{aside}</header>{children}</section>}
function Row({name,value,emphasis=false}:{name:string;value:React.ReactNode;emphasis?:boolean}){return <div className={"fact"+(emphasis?" emphasis":"")}><dt>{name}</dt><dd>{value}</dd></div>}
function Preview(){
 const [persona,setPersona]=useState<Persona>("operator");
 const [scenario,setScenario]=useState<Scenario>("paid");
 const [custom,setCustom]=useState<OrderDetail|null>(null);
 const [open,setOpen]=useState<"request"|"approve"|"reject"|null>(null);
 const [amount,setAmount]=useState("30.00");
 const [reason,setReason]=useState<"PRICING_CORRECTION"|"CUSTOMER_SERVICE"|"OTHER">("PRICING_CORRECTION");
 const [note,setNote]=useState("");
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const errorRef=useRef<HTMLParagraphElement>(null);
 const opener=useRef<HTMLElement|null>(null);
 function captureOpener(){opener.current=document.activeElement instanceof HTMLElement?document.activeElement:null;}
 const session=sessions[persona],order=custom??(persona==="foreign"?foreignOrder:orderByRole[persona][scenario]??orders.draft);
 const payment=order.payment;
 const refund=order.refunds[0];
 const canApprove=persona==="finance"&&refund?.status==="REQUESTED"&&refund.requester.id!==session.user.id&&Boolean(refund.approvalFingerprint);
 const canWithdraw=persona==="operator"&&refund?.status==="REQUESTED"&&refund.requester.id===session.user.id;
 useEffect(()=>{if(error)errorRef.current?.focus()},[error]);
 function change(p:Persona,s:Scenario){setPersona(p);setScenario(s);setCustom(null);setNotice("");setError("");setOpen(null);}
 function transition(s:Scenario,message:string){setScenario(s);setCustom(null);setNotice(message);setOpen(null);setError("");}
 function request(){captureOpener();setNote("");setAmount("30.00");setReason("PRICING_CORRECTION");setError("");setOpen("request");}
 function submit(e:React.FormEvent){
  e.preventDefault();setError("");
  if(open==="request"){
   const match=/^\d{1,7}(?:\.\d{1,2})?$/.test(amount.trim());
   const minor=match?Math.round(Number(amount)*100):0;
   if(!payment||minor<=0||minor>payment.refundableMinor){setError("Enter a positive amount within the available refund balance.");return;}
   if(!note.trim()){setError("Enter the refund explanation.");return;}
   // Preview-only deterministic response. No server or Stripe call, never production authorization.
   const sample=orders.requested.refunds[0]!;
   setCustom({...order,payment:{...payment,heldMinor:payment.heldMinor+minor,refundableMinor:payment.refundableMinor-minor},refunds:[{...sample,id:crypto.randomUUID(),amountMinor:minor,reason,note:note.trim(),approvalFingerprint:null},...order.refunds],capabilities:{...order.capabilities,requestRefund:false}});
   setOpen(null);setNotice("Fixture request recorded. Funds held in the simulated response; no money moved.");
  }else if(open==="approve"){transition("approved","Fixture approval recorded. Stripe submission has not occurred.");}
  else if(open==="reject"){if(!note.trim()){setError("Enter a rejection explanation.");return;}transition("rejected","Fixture rejection recorded; held amount released in the simulated response.");}
 }
 const heading=order.status==="PAID"?"Paid order":order.status==="PAYMENT_PENDING"?"Payment in progress":order.status==="RESERVED"?"Stock reserved":label(order.status);
 return <><a className="skip" href="#content">Skip to order details</a><div className="shell">
 <aside className="rail"><div className="brand"><span className="brand-mark">C</span> CommerceOS</div><div className="workspace"><span className="workspace-icon">{session.tenants[0]?.name.charAt(0)}</span><div><strong>{session.tenants[0]?.name}</strong><small>Merchant workspace</small></div></div><nav aria-label="Current workspace"><span className="nav-active" aria-current="page">▤ <span>Orders</span></span></nav><div className="rail-bottom"><small>Sandbox · Fixture preview</small><strong>{session.user.displayName}</strong><span>{label(persona)}</span></div></aside>
 <main id="content" className="main" tabIndex={-1}><div className="top"><span className="crumb">Orders <span aria-hidden="true">/</span> <strong>{order.number}</strong></span><span className="sandbox"><span className="dot"/> Sandbox</span></div>
 <div className="preview" role="region" aria-label="Development fixture controls"><strong>Interaction preview</strong><span>Simulated responses · no payments</span><label>Role<select aria-label="Role" value={persona} onChange={e=>change(e.target.value as Persona,scenario)}>{(["operator","finance","viewer","foreign"] as const).map(p=><option key={p} value={p}>{label(p)}</option>)}</select></label><label>Scenario<select aria-label="Scenario" value={scenario} disabled={persona==="foreign"} onChange={e=>change(persona,e.target.value as Scenario)}>{states.map(s=><option key={s} value={s}>{label(s)}</option>)}</select></label></div>
 <header className="order-header"><div><p className="eyebrow">{heading}</p><h1>{order.number}</h1><div className="meta">{order.sku.name} × {order.quantity} <span>·</span> {money(order.totalMinor)} <span>·</span> Updated {date(order.updatedAt)}</div><div className="badges"><Status value={order.status}/>{order.reservation&&<Status value={order.reservation.status}/>}</div></div><div className="actions">
 {order.capabilities.reserve&&persona!=="foreign"&&<button onClick={()=>transition("reserved","Fixture stock reservation confirmed.")}>Reserve stock</button>}
 {order.capabilities.startCheckout&&<button onClick={()=>transition("starting","Fixture checkout preparation started.")}>Start checkout</button>}
 {order.capabilities.requestRefund&&<button onClick={request}>Request refund</button>}
 {canApprove&&<button onClick={()=>{captureOpener();setOpen("approve");setError("")}}>Review & approve</button>}
 {order.capabilities.reconcile&&<button className="secondary" onClick={()=>setNotice("Read-only reconciliation requested in preview. Status remains unchanged.")}>Request reconciliation</button>}
 {order.capabilities.cancel&&persona!=="foreign"&&<button className="secondary" onClick={()=>transition(order.payment?"verifying":"canceled",order.payment?"Fixture cancellation pending verification. Stock stays held.":"Fixture order canceled.")}>Cancel order</button>}
 </div></header>
 <div className="live" role="status" aria-live="polite">{notice}</div>
 {order.attention&&<div className="attention" role="status"><span className="alert-icon" aria-hidden="true">!</span><div><strong>Needs attention</strong><p>{order.attention.message}</p><small>Since {date(order.attention.since)}</small></div></div>}
 <div className="columns"><div className="left">
 <Panel title="Order & stock" aside={<span className="muted">Main warehouse</span>}><div className="item"><span className="product-mark" aria-hidden="true">▧</span><div><strong>{order.sku.name}</strong><small>{order.sku.code}</small></div><span className="item-price">{money(order.unitPriceMinor)} × {order.quantity}<strong>{money(order.totalMinor)}</strong></span></div><dl><Row name="Stock status" value={order.reservation?<Status value={order.reservation.status}/>:"Not reserved"}/><Row name="Reserved quantity" value={order.reservation?.status==="ACTIVE"||order.reservation?.status==="CLOSING"?order.reservation.quantity:0}/><Row name="Reservation deadline" value={date(order.reservation?.expiresAt??null)}/></dl></Panel>
 <Panel title="Refund requests" aside={<span className="count">{order.refunds.length}</span>}>{order.refunds.length===0?<div className="empty">No refund requests for this order.</div>:order.refunds.map(r=><article key={r.id} className="refund"><div className="refund-top"><strong className="refund-amount">{money(r.amountMinor)}</strong><Status value={r.status}/></div><p>{refundProgress[r.status]}</p><dl><Row name="Reason" value={label(r.reason)}/><Row name="Requested by" value={r.requester.name}/><Row name="Explanation" value={r.note}/><Row name="Approved by" value={r.approver?.name??"—"}/><Row name="Provider reference" value={r.providerReference??"—"}/></dl>{r.attention&&<p className="warning-text">{r.attention.message}</p>}{r.id===refund?.id&&<div className="actions inline">{canApprove&&<button className="secondary" onClick={()=>{captureOpener();setOpen("reject");setNote("");setError("")}}>Reject request</button>}{canWithdraw&&<button className="secondary" onClick={()=>transition("withdrawn","Fixture withdrawal recorded.")}>Withdraw request</button>}</div>}</article>)}</Panel>
 <Panel title="Activity"><div className="timeline"><div><span className="timeline-dot"/><strong>{refund?label(refund.status):label(order.status)}</strong><p>{refund?refundProgress[refund.status]:"Current order state"}</p><small>{date(order.updatedAt)} · Fixture snapshot</small></div>{payment?.capturedMinor? <div><span className="timeline-dot"/><strong>Payment confirmed</strong><p>{money(payment.capturedMinor)} captured</p></div>:null}<div><span className="timeline-dot"/><strong>Order created</strong><p>{order.sku.name} · {order.quantity} item(s)</p></div></div></Panel>
 </div><div className="right">
 <Panel title="Financial summary"><dl><Row name="Order total" value={money(order.totalMinor)} emphasis/><Row name="Captured" value={money(payment?.capturedMinor??0)}/><Row name="Refunded" value={money(payment?.refundedMinor??0)}/><Row name="Held for refunds" value={money(payment?.heldMinor??0)}/><Row name="Available to refund" value={money(payment?.refundableMinor??0)} emphasis/><Row name="Net paid" value={money(payment?.netPaidMinor??0)}/></dl><p className="panel-note">Refunds do not return stock to inventory.</p></Panel>
 <Panel title="Payment" aside={payment?<Status value={payment.status}/>:<Status value="NOT_STARTED"/>}><dl><Row name="Provider" value="Stripe sandbox"/><Row name="Reference" value={<span className="mono">{payment?.providerReference??"—"}</span>}/><Row name="Last checked" value={date(payment?.lastCheckedAt??null)}/><Row name="Next check" value={date(payment?.nextCheckAt??null)}/></dl>{payment?.checkoutUrl&&<button className="wide secondary" onClick={()=>setNotice("Fixture only: no external Checkout opened.")}>Open sandbox checkout (preview)</button>}{payment?.status==="VERIFYING"&&<p className="panel-note">Payment is not confirmed. Stock remains held.</p>}</Panel>
 <div className="context"><strong>Operator guidance</strong><p>Only confirmed provider outcomes change financial balances. A held refund is not a completed refund.</p></div>
 </div></div>
 </main></div>
 <Dialog.Root open={open!==null} onOpenChange={v=>{if(!v){setOpen(null);setError("")}}}><Dialog.Portal><Dialog.Overlay className="overlay"/><Dialog.Content className="dialog" onCloseAutoFocus={e=>{e.preventDefault();const target=opener.current; if(target?.isConnected)target.focus();else document.getElementById("content")?.focus();}}> <Dialog.Title>{open==="request"?"Request a refund":open==="approve"?"Approve refund":"Reject refund"}</Dialog.Title><Dialog.Description>Order {order.number} · {open==="request"?"Finance approval required. Stock will not be returned.":"Review the exact request before confirming."}</Dialog.Description><form onSubmit={submit}>{open==="request"?<><label>Amount (USD)<input inputMode="decimal" value={amount} onChange={e=>setAmount(e.target.value)} required/></label><small>Available: {money(payment?.refundableMinor??0)}</small><label>Reason<select value={reason} onChange={e=>setReason(e.target.value as typeof reason)}><option value="PRICING_CORRECTION">Pricing correction</option><option value="CUSTOMER_SERVICE">Customer service</option><option value="OTHER">Other</option></select></label><label>Explanation<textarea value={note} onChange={e=>setNote(e.target.value)} maxLength={500} required rows={3}/></label></>:<><dl><Row name="Requested amount" value={money(refund?.amountMinor??0)}/><Row name="Requested by" value={refund?.requester.name}/><Row name="Reason" value={refund?.note}/></dl>{open==="reject"&&<label>Rejection explanation<textarea value={note} onChange={e=>setNote(e.target.value)} required maxLength={500}/></label>}</>}{error&&<p className="error" role="alert" tabIndex={-1} ref={errorRef}>{error}</p>}<div className="actions dialog-actions"><Dialog.Close asChild><button type="button" className="secondary">Cancel</button></Dialog.Close><button type="submit">{open==="request"?"Send request":open==="approve"?"Approve "+money(refund?.amountMinor??0):"Reject"}</button></div></form></Dialog.Content></Dialog.Portal></Dialog.Root>
 </>;
}
createRoot(document.getElementById("root")!).render(<React.StrictMode><Preview/></React.StrictMode>);
