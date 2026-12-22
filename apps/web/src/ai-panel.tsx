import React,{useEffect,useState,useRef} from "react";
import {AiAvailability,AiCase,AiResult,AiProposal as ProposalSchema} from "../../../packages/contracts/src/ai.js";
import type {AiProposal,AiResult as Result} from "../../../packages/contracts/src/ai.js";
import "./ai-panel.css";
type Props={tenant:string;orderId:string;orderVersion:number;csrf:string;blocked:boolean;onRequest:(id:string,fingerprint:string)=>void};
const descriptions:Record<string,string>={MISSING_EVIDENCE:"Provide an exact, documented adjustment amount and reason.",INELIGIBLE:"Current order or payment is not eligible, or the attested amount exceeds the available balance.",MODEL_UNAVAILABLE:"The analysis service is unavailable. No refund was requested.",INVALID_MODEL_OUTPUT:"The analysis response did not meet the required contract.",MODEL_ABSTAINED:"No supported proposal was identified.",EVIDENCE_MISMATCH:"The proposed terms did not match the evidence or policy.",STALE_CONTEXT:"Order state changed. Refresh and analyze again."};
const money=(n:number)=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(n/100);
export function AiPanel({tenant,orderId,orderVersion,csrf,blocked,onRequest}:Props){
 const [availability,setAvailability]=useState<ReturnType<typeof AiAvailability.parse>|null>(null);
 const [caseText,setCaseText]=useState(""),[amount,setAmount]=useState(""),[reason,setReason]=useState<""|"PRICING_CORRECTION"|"CUSTOMER_SERVICE"|"OTHER">("");
 const [attested,setAttested]=useState(false),[result,setResult]=useState<Result|null>(null),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const request=useRef<{key:string;serialized:string}|null>(null),controller=useRef<AbortController|null>(null);
 useEffect(()=>{const c=new AbortController();void fetch("/api/v1/ai/status",{signal:c.signal,credentials:"same-origin",cache:"no-store"}).then(r=>r.ok?r.json():null).then(x=>{if(!c.signal.aborted){const a=AiAvailability.safeParse(x);setAvailability(a.success?a.data:null);}}).catch(()=>{});return()=>c.abort();},[]);
 useEffect(()=>{controller.current?.abort();request.current=null;setResult(null);setConfirmed(false);setBusy(false);setError("");return()=>controller.current?.abort();},[orderVersion,orderId,tenant]);
 function edit(){setResult(null);setConfirmed(false);setError("");request.current=null;}
 async function analyze(e:React.FormEvent){e.preventDefault();if(busy||blocked)return;
  const minor=/^\d{1,7}(?:\.\d{1,2})?$/.test(amount.trim())?Math.round(Number(amount)*100):null;
  const parsed=AiCase.safeParse({caseText,attestedAmountMinor:attested?minor:null,attestedReason:attested&&reason?reason:null});
  if(!parsed.success){setError("Enter a case description and a valid USD amount.");return;}
  const serialized=JSON.stringify(parsed.data);if(request.current?.serialized!==serialized)request.current={key:crypto.randomUUID(),serialized};
  const c=new AbortController();controller.current?.abort();controller.current=c;setBusy(true);setError("");setResult(null);setConfirmed(false);
  try{const r=await fetch("/api/v1/tenants/"+tenant+"/orders/"+orderId+"/ai/proposals",{method:"POST",credentials:"same-origin",signal:c.signal,headers:{"Content-Type":"application/json","X-CSRF-Token":csrf,"Idempotency-Key":request.current.key},body:serialized});
   if(!r.ok){setError(r.status===429?"Analysis limit reached. Try later.":"Analysis not accepted. Check current permissions and order state.");return;}
   const value=AiResult.parse(await r.json());if(!c.signal.aborted)setResult(value);
  }catch{if(!c.signal.aborted)setError("Analysis response unavailable. Retry the same case.");}finally{if(!c.signal.aborted)setBusy(false);}
 }
 if(!availability?.enabled)return null;
 const proposal:AiProposal|null=result?.kind==="PROPOSAL"?result.proposal:null;
 return <section className="panel ai-panel" aria-labelledby="ai-title"><header className="panel-head"><h2 id="ai-title">AI-assisted refund analysis</h2><small>{availability.mode==="simulation"?"Simulated model":"Model-assisted"}</small></header>
 <p>Analyze a synthetic case using current order facts and refund policy. The model cannot request or approve a refund. Do not enter personal or payment-card information.</p>
 <form onSubmit={analyze}>
 <label>Case description<textarea value={caseText} onChange={e=>{setCaseText(e.target.value);edit();}} required maxLength={1200} disabled={busy||blocked} placeholder="Describe the documented adjustment…"/></label>
 <div className="ai-fields"><label>Documented amount (USD)<input inputMode="decimal" value={amount} onChange={e=>{setAmount(e.target.value);edit();}} disabled={busy||blocked}/></label><label>Documented reason<select value={reason} onChange={e=>{setReason(e.target.value as typeof reason);edit();}} disabled={busy||blocked}><option value="">Select a reason</option><option value="PRICING_CORRECTION">Pricing correction</option><option value="CUSTOMER_SERVICE">Customer service</option><option value="OTHER">Other</option></select></label></div>
 <label className="ai-check"><input type="checkbox" checked={attested} onChange={e=>{setAttested(e.target.checked);edit();}} disabled={busy||blocked}/>I attest that these exact terms are supported by the documented case.</label>
 <button type="submit" disabled={busy||blocked}>{busy?"Analyzing…":"Analyze case"}</button>
 </form>
 {error&&<p role="alert" className="ai-error">{error}</p>}
 {result?.kind==="ABSTAIN"&&<div role="status" className="attention"><strong>No proposal</strong><p>{descriptions[result.code]}</p><small>No refund requested.</small></div>}
 {proposal&&<div className="ai-proposal"><h3>Proposed refund · {money(proposal.amountMinor)}</h3><p>{proposal.reason.toLowerCase().replaceAll("_"," ")} · Policy v{proposal.policyVersion}</p><p>{proposal.note}</p><h4>Evidence</h4><ul>{proposal.evidence.map(e=><li key={e.id}><strong>{e.label}</strong><span>{e.fact}</span><small className="ai-ref">{e.id}</small></li>)}</ul><small>Expires {new Date(proposal.expiresAt).toISOString()} · {proposal.trace.model} · {proposal.trace.latencyMs} ms</small>
 <label className="ai-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} disabled={blocked}/>I reviewed these exact terms and want to request this refund for independent finance approval.</label>
 <button type="button" disabled={!confirmed||blocked||busy} onClick={()=>{setConfirmed(false);onRequest(proposal.id,proposal.fingerprint);}}>Request proposed refund</button><p>No money moves until independent finance approval and provider confirmation.</p></div>}
 </section>
}

// Finance sees the same immutable evidence attached to the already-requested refund.
export function AiRefundEvidence({tenant,refundId}:{tenant:string;refundId:string}){
 const [proposal,setProposal]=useState<AiProposal|null>(null);
 useEffect(()=>{const c=new AbortController();setProposal(null);void fetch("/api/v1/tenants/"+tenant+"/refunds/"+refundId+"/ai-proposal",{credentials:"same-origin",cache:"no-store",signal:c.signal}).then(r=>r.ok?r.json():null).then(value=>{if(c.signal.aborted)return;const p=ProposalSchema.safeParse(value);setProposal(p.success?p.data:null);}).catch(()=>{});return()=>c.abort();},[tenant,refundId]);
 if(!proposal)return null;
 return <section className="ai-proposal" aria-label="AI proposal evidence"><h3>AI-assisted request evidence</h3><p>Operator-attested terms · {money(proposal.amountMinor)} · Policy v{proposal.policyVersion}. Independently verify before approval.</p><ul>{proposal.evidence.map(e=><li key={e.id}><strong>{e.label}</strong><span>{e.fact}</span><small className="ai-ref">{e.id}</small></li>)}</ul><small>{proposal.trace.mode==="simulation"?"Simulated model":"Model-assisted"} · {proposal.trace.model}</small></section>;
}
