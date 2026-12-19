import {describe,it,expect} from "vitest";
import {spawn} from "node:child_process";
import {chromium} from "@playwright/test";
import {mkdir} from "node:fs/promises";
const url=process.env.TEST_DATABASE_URL;
describe.skipIf(!url||new URL(url).port!=="55432")("standalone local review entry — no external credentials",()=>{
 it("starts built application, authenticates synthetic identities and completes a browser-created order through refund approval",async()=>{
  const process=spawn(globalThis.process.execPath,[".runtime/apps/api/src/review-local.js"],{env:{...globalThis.process.env,NODE_ENV:"test",COMMERCEOS_TEST_AUTH:"1",COMMERCEOS_LOCAL_REVIEW:"1",TEST_DATABASE_URL:url!,STRIPE_SANDBOX_SECRET_KEY:"",GOOGLE_CLIENT_SECRET:""},stdio:["ignore","pipe","pipe"]});
  let logs="";process.stdout.on("data",chunk=>{logs+=String(chunk);});process.stderr.on("data",chunk=>{logs+=String(chunk);});
  let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  const origin="http://127.0.0.1:4173";
  try{
   for(let i=0;i<200&&!logs.includes("LOCAL SIMULATED PRODUCT REVIEW:");i++){if(process.exitCode!==null)throw Error("Review entry exited: "+logs);await new Promise(r=>setTimeout(r,100));}
   expect(logs).toContain("LOCAL SIMULATED PRODUCT REVIEW:");
   const ready=await fetch(origin+"/health/ready");expect(ready.status).toBe(200);expect((await ready.json()).schemaVersion).toBe(5);
   browser=await chromium.launch();
   const operator=await browser.newContext({viewport:{width:1440,height:1000}}),finance=await browser.newContext({viewport:{width:1440,height:1000}});
   const page=await operator.newPage(),fp=await finance.newPage();
   await page.goto(origin+"/auth/login");await page.getByRole("link",{name:"Alex Morgan · operator"}).click();await page.getByRole("heading",{name:"Orders",exact:true}).waitFor();
   await mkdir("test-results/integrated/review",{recursive:true});await page.getByText("Field bag",{exact:false}).first().waitFor();await page.screenshot({path:"test-results/integrated/review/seeded-orders.png",fullPage:true});
   await page.getByRole("button",{name:"Inventory",exact:true}).click();await page.getByRole("cell",{name:"Field bag",exact:true}).waitFor();await page.screenshot({path:"test-results/integrated/review/seeded-inventory.png",fullPage:true});
   await page.setViewportSize({width:360,height:800});await page.screenshot({path:"test-results/integrated/review/seeded-inventory-mobile.png",fullPage:true});await page.setViewportSize({width:1440,height:1000});
   await page.getByRole("button",{name:"Orders",exact:true}).click();
   await fp.goto(origin+"/auth/login");await fp.getByRole("link",{name:"Sam Rivera · finance"}).click();await fp.goto(origin+"/refunds");await fp.getByText("Customer service adjustment",{exact:false}).first().waitFor();await fp.screenshot({path:"test-results/integrated/review/seeded-approvals.png",fullPage:true});
   await page.getByRole("button",{name:"+ New order"}).focus();await page.keyboard.press("Enter");const modal=page.getByRole("dialog");await modal.getByRole("combobox").locator("option").filter({hasText:"Field bag"}).waitFor({state:"attached"});await modal.getByRole("combobox").selectOption({label:"Field bag · $100.00 · 11 available"});
   await modal.getByRole("button",{name:"Create order",exact:true}).click();await page.getByRole("button",{name:"Reserve stock",exact:true}).click();await page.getByRole("button",{name:"Start checkout",exact:true}).click();
   const orderPath=new URL(page.url()).pathname;
   await page.getByRole("link",{name:"Open simulated Checkout"}).click();
   const [confirmation]=await Promise.all([page.waitForResponse(r=>r.request().method()==="POST"&&r.url().includes("/__review/checkout/")),page.getByRole("button",{name:"Confirm simulated payment"}).click()]);
   expect(confirmation.status(),"Simulated Checkout form must pass CSRF and redirect").toBe(303);
   await page.waitForURL(origin+orderPath);
   await page.getByRole("button",{name:"Request refund",exact:true}).click({timeout:15000});const refund=page.getByRole("dialog");await refund.getByLabel("Amount (USD)").fill("30.00");await refund.getByLabel("Explanation").fill("Hands-on smoke refund");
   await refund.getByRole("button",{name:"Send request"}).click();await page.getByText("Hands-on smoke refund",{exact:true}).waitFor();
   await fp.goto(origin+"/refunds");
   const entry=fp.locator("article.refund").filter({hasText:"Hands-on smoke refund"});await entry.getByRole("button",{name:"Review & approve"}).click();
   await fp.getByRole("dialog").getByText("$30.00",{exact:true}).first().waitFor();await fp.getByRole("dialog").getByRole("button",{name:/Approve/}).click();
   await fp.getByText("Approval recorded.",{exact:true}).waitFor();
   await page.goto(origin+orderPath);await page.getByText("Provider confirmed the refund.",{exact:true}).waitFor({timeout:20000});
   await page.screenshot({path:"test-results/integrated/review/complete-journey.png",fullPage:true});
   await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption({label:"Cedar Workshop"});await page.getByText("Workshop apron",{exact:false}).first().waitFor();expect(await page.getByText("Field bag",{exact:false}).count()).toBe(0);expect(await page.getByRole("button",{name:"+ New order"}).count()).toBe(0);
   await page.screenshot({path:"test-results/integrated/review/tenant-switch-viewer.png",fullPage:true});
   await page.getByRole("button",{name:"Sign out",exact:true}).click();await page.getByRole("link",{name:"Choose local test identity"}).waitFor();
   await operator.close();await finance.close();
  }finally{
   await browser?.close();if(process.exitCode===null){process.kill("SIGTERM");await new Promise<void>(resolve=>{process.once("exit",()=>resolve());setTimeout(()=>{if(process.exitCode===null)process.kill("SIGKILL");resolve();},5000).unref();});}
  }
 },90000);
});
