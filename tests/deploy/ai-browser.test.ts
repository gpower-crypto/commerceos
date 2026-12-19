import {describe,it,expect} from "vitest";
import {spawn} from "node:child_process";
import {chromium} from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {mkdir} from "node:fs/promises";
import {OrderDetail} from "../../packages/contracts/src/index.js";
const url=process.env.TEST_DATABASE_URL;
describe.skipIf(!url||new URL(url).port!=="55432")("W6 local simulated model, real API/DB/browser",()=>{
 it("abstains without evidence, generates a proposal, confirms once and settles only after independent finance approval",async()=>{
  const child=spawn(process.execPath,[".runtime/apps/api/src/review-local.js"],{env:{...process.env,NODE_ENV:"test",COMMERCEOS_TEST_AUTH:"1",COMMERCEOS_LOCAL_REVIEW:"1",TEST_DATABASE_URL:url!,STRIPE_SANDBOX_SECRET_KEY:"",GOOGLE_CLIENT_SECRET:"",OPENAI_API_KEY:""},stdio:["ignore","pipe","pipe"]});
  let logs="";child.stdout.on("data",c=>{logs+=String(c);});child.stderr.on("data",c=>{logs+=String(c);});
  let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  const origin="http://127.0.0.1:4173",prefix="/api/v1/tenants/10000000-0000-4000-8000-000000000001";
  try{
   for(let i=0;i<200&&!logs.includes("LOCAL SIMULATED PRODUCT REVIEW:");i++){if(child.exitCode!==null)throw Error("Review exited: "+logs);await new Promise(r=>setTimeout(r,100));}
   expect(logs).toContain("LOCAL SIMULATED PRODUCT REVIEW:");
   browser=await chromium.launch();const operator=await browser.newContext({viewport:{width:1440,height:1000}}),finance=await browser.newContext({viewport:{width:1440,height:1000}});
   const page=await operator.newPage(),fp=await finance.newPage();
   await page.goto(origin+"/auth/login");await page.getByRole("link",{name:"Alex Morgan · operator"}).click();await page.getByRole("heading",{name:"Orders",exact:true}).waitFor();
   await page.getByRole("button",{name:/Field bag/}).click();await page.getByRole("heading",{name:"AI-assisted refund analysis",exact:true}).waitFor();
   const orderId=new URL(page.url()).pathname.split("/").at(-1)!;
   const current=async()=>OrderDetail.parse(await (await operator.request.get(origin+prefix+"/orders/"+orderId)).json());
   const before=await current();expect(before.payment?.refundedMinor).toBe(3000);expect(before.payment?.heldMinor).toBe(0);
   const panel=page.getByRole("region",{name:"AI-assisted refund analysis"});
   await panel.getByLabel("Case description").fill("Documented USD 10 price difference in synthetic case");
   await panel.getByRole("button",{name:"Analyze case"}).click();await panel.getByText("No proposal",{exact:true}).waitFor();expect((await current()).refunds).toHaveLength(before.refunds.length);
   await panel.getByLabel("Documented amount (USD)").fill("10.00");await panel.getByLabel("Documented reason").selectOption("PRICING_CORRECTION");await panel.getByLabel(/I attest/).check();await panel.getByRole("button",{name:"Analyze case"}).click();
   await panel.getByRole("heading",{name:"Proposed refund · $10.00"}).waitFor();
   expect(await panel.getByRole("button",{name:"Request proposed refund"}).isEnabled()).toBe(false);
   const unchanged=await current();expect(unchanged.payment?.heldMinor).toBe(0);expect(unchanged.refunds).toHaveLength(before.refunds.length);
   await mkdir("test-results/integrated/ai",{recursive:true});await page.screenshot({path:"test-results/integrated/ai/proposal-desktop.png",fullPage:true});
   expect((await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa"]).analyze()).violations.map(v=>v.id)).toEqual([]);
   await page.setViewportSize({width:320,height:800});expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);await page.screenshot({path:"test-results/integrated/ai/proposal-mobile.png",fullPage:true});await page.setViewportSize({width:1440,height:1000});
   await panel.getByLabel(/I reviewed these exact terms/).check();await panel.getByRole("button",{name:"Request proposed refund"}).click();
   await page.getByText("AI-assisted refund request accepted.",{exact:true}).waitFor();
   const requested=await current();expect(requested.payment?.heldMinor).toBe(1000);expect(requested.payment?.refundedMinor).toBe(3000);expect(requested.refunds).toHaveLength(before.refunds.length+1);
   const r=requested.refunds.find(x=>x.status==="REQUESTED");expect(r?.amountMinor).toBe(1000);
   await fp.goto(origin+"/auth/login");await fp.getByRole("link",{name:"Sam Rivera · finance"}).click();await fp.getByRole("heading",{name:"Orders",exact:true}).waitFor();await fp.goto(origin+"/refunds");
   const entry=fp.locator("article.refund").filter({hasText:"Operator-attested adjustment; AI-assisted proposal."});await entry.getByRole("button",{name:"Review & approve"}).click();await fp.getByRole("dialog").getByRole("heading",{name:"AI-assisted request evidence"}).waitFor();await fp.screenshot({path:"test-results/integrated/ai/finance-evidence.png",fullPage:true});await fp.getByRole("dialog").getByRole("button",{name:/Approve/}).click();
   await fp.getByText("Approval recorded.",{exact:true}).waitFor();await page.getByRole("button",{name:"Refresh order"}).click();
   for(let i=0;i<30;i++){const d=await current();if(d.refunds.find(x=>x.id===r?.id)?.status==="SUCCEEDED")break;await new Promise(resolve=>setTimeout(resolve,500));}
   const final=await current();expect(final.payment).toMatchObject({capturedMinor:10000,refundedMinor:4000,heldMinor:0,refundableMinor:6000});expect(final.refunds.find(x=>x.id===r?.id)?.status).toBe("SUCCEEDED");
   await page.reload();await page.getByText("Operator-attested adjustment; AI-assisted proposal.",{exact:false}).first().waitFor();await page.screenshot({path:"test-results/integrated/ai/approved-and-reconciled.png",fullPage:true});
  }finally{await browser?.close();if(child.exitCode===null){child.kill("SIGTERM");await new Promise<void>(resolve=>{child.once("exit",()=>resolve());setTimeout(()=>{if(child.exitCode===null)child.kill("SIGKILL");resolve();},5000).unref();});}}
 },90000);
});
