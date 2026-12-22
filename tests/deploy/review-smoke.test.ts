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
   const ready=await fetch(origin+"/health/ready");expect(ready.status).toBe(200);expect((await ready.json()).schemaVersion).toBe(6);
   browser=await chromium.launch();
   const operator=await browser.newContext({viewport:{width:1440,height:1000}}),finance=await browser.newContext({viewport:{width:1440,height:1000}});
   const page=await operator.newPage(),fp=await finance.newPage();
   // Move focus solely with Tab and activate with Enter; no click or programmatic focus for the main workflow.
   const tabTo=async(p:typeof page,target:ReturnType<typeof page.getByRole>)=>{await target.waitFor();for(let i=0;i<100;i++){if(await target.evaluate(e=>e===document.activeElement))return;await p.keyboard.press("Tab");}throw Error("Keyboard focus could not reach the target");};
   const enter=async(p:typeof page,target:ReturnType<typeof page.getByRole>)=>{await tabTo(p,target);await p.keyboard.press("Enter");};
   await page.goto(origin+"/auth/login");await enter(page,page.getByRole("link",{name:"Alex Morgan · operator"}));await page.getByRole("heading",{name:"Orders",exact:true}).waitFor();
   await mkdir("test-results/integrated/review",{recursive:true});await page.getByText("Field bag",{exact:false}).first().waitFor();await page.screenshot({path:"test-results/integrated/review/seeded-orders.png",fullPage:true});
   await page.getByRole("button",{name:"Inventory",exact:true}).click();await page.getByRole("cell",{name:"Field bag",exact:true}).waitFor();await page.screenshot({path:"test-results/integrated/review/seeded-inventory.png",fullPage:true});
   await page.setViewportSize({width:360,height:800});await page.screenshot({path:"test-results/integrated/review/seeded-inventory-mobile.png",fullPage:true});await page.setViewportSize({width:1440,height:1000});
   await page.getByRole("button",{name:"Orders",exact:true}).click();
   await fp.goto(origin+"/auth/login");await enter(fp,fp.getByRole("link",{name:"Sam Rivera · finance"}));await fp.getByRole("heading",{name:"Orders",exact:true}).waitFor();await fp.goto(origin+"/refunds");await fp.getByText("Customer service adjustment",{exact:false}).first().waitFor();await fp.screenshot({path:"test-results/integrated/review/seeded-approvals.png",fullPage:true});
   await enter(page,page.getByRole("button",{name:"+ New order"}));const modal=page.getByRole("dialog");await modal.getByRole("combobox").locator("option").filter({hasText:"Field bag"}).waitFor({state:"attached"});await tabTo(page,modal.getByRole("combobox"));await page.keyboard.press("Home");await page.keyboard.press("ArrowDown");expect(await modal.getByRole("combobox").locator("option:checked").textContent()).toContain("Field bag");
   let firstKey:string|null=null,retryKey:string|null=null,acceptedStatus=0;
   await page.route(/\/api\/v1\/tenants\/[^/]+\/orders$/,async route=>{
    if(route.request().method()!=="POST"){await route.continue();return;}
    const key=route.request().headers()["idempotency-key"]??null;
    if(!firstKey){firstKey=key;const result=await route.fetch();acceptedStatus=result.status();await route.abort("failed");}
    else{retryKey=key;await route.continue();}
   });
   await enter(page,modal.getByRole("button",{name:"Create order",exact:true}));await modal.getByRole("button",{name:"Retry identical request",exact:true}).waitFor();
   expect(acceptedStatus).toBe(201);expect(firstKey).toBeTruthy();await page.screenshot({path:"test-results/integrated/review/lost-client-response.png"});
   await page.reload();await page.getByRole("button",{name:"Retry identical request",exact:true}).waitFor();await enter(page,page.getByRole("button",{name:"Retry identical request",exact:true}));await page.getByRole("button",{name:"Reserve stock",exact:true}).waitFor();expect(retryKey).toBe(firstKey);
   await page.unroute(/\/api\/v1\/tenants\/[^/]+\/orders$/);
   await enter(page,page.getByRole("button",{name:"Reserve stock",exact:true}));await enter(page,page.getByRole("button",{name:"Start checkout",exact:true}));
   const orderPath=new URL(page.url()).pathname;
   await enter(page,page.getByRole("link",{name:"Open simulated Checkout"}));
   const [confirmation]=await Promise.all([page.waitForResponse(r=>r.request().method()==="POST"&&r.url().includes("/__review/checkout/")),enter(page,page.getByRole("button",{name:"Confirm simulated payment"}))]);
   expect(confirmation.status(),"Simulated Checkout form must pass CSRF and redirect").toBe(303);
   await page.waitForURL(origin+orderPath);
   await enter(page,page.getByRole("button",{name:"Request refund",exact:true}));const refund=page.getByRole("dialog");await tabTo(page,refund.getByLabel("Amount (USD)"));await page.keyboard.press("Control+A");await page.keyboard.type("30.00");const note="Hands-on smoke refund <img src=x onerror=window.__cosInjected=1>";await tabTo(page,refund.getByLabel("Explanation"));await page.keyboard.type(note);
   await enter(page,refund.getByRole("button",{name:"Send request"}));await page.getByText(note,{exact:true}).waitFor();expect(await page.locator("img[src=x]").count()).toBe(0);expect(await page.evaluate(()=>typeof (window as unknown as {__cosInjected?:number}).__cosInjected)).toBe("undefined");
   await fp.goto(origin+"/refunds");
   const entry=fp.locator("article.refund").filter({hasText:"Hands-on smoke refund"});await enter(fp,entry.getByRole("button",{name:"Review & approve"}));
   await fp.getByRole("dialog").getByText("$30.00",{exact:true}).first().waitFor();await enter(fp,fp.getByRole("dialog").getByRole("button",{name:/Approve/}));
   await fp.getByText("Approval recorded.",{exact:true}).waitFor();
   await page.goto(origin+orderPath);await page.getByText("Provider confirmed the refund.",{exact:true}).waitFor({timeout:20000});
   await page.screenshot({path:"test-results/integrated/review/complete-journey.png",fullPage:true});
   const rivalContext=await browser.newContext({viewport:{width:1440,height:1000}}),rival=await rivalContext.newPage();
   try{
    await rival.goto(origin+"/auth/login");await rival.getByRole("link",{name:"Alex Morgan · operator"}).click();await rival.goto(origin+orderPath);
    for(const [i,p] of [page,rival].entries()){await p.getByRole("button",{name:"Request refund",exact:true}).click();await p.getByRole("dialog").getByLabel("Amount (USD)").fill("40.00");await p.getByRole("dialog").getByLabel("Explanation").fill("Competing browser refund "+i);}
    const responses=await Promise.all([page,rival].map(async p=>{const [res]=await Promise.all([p.waitForResponse(r=>r.url().endsWith("/refunds")&&r.request().method()==="POST"),p.getByRole("dialog").getByRole("button",{name:"Send request"}).click()]);return res.status();}));
    expect([...responses].sort()).toEqual([201,409]);const winner=responses.indexOf(201),loser=1-winner,winning=[page,rival][winner]!,losing=[page,rival][loser]!;
    await losing.getByRole("dialog").getByText("Only $30.00 remains available to refund. Review the balance and submit a new request.",{exact:true}).waitFor();
    await losing.screenshot({path:"test-results/integrated/review/refund-capacity-conflict.png",fullPage:true});
    const winningRequest=winning.locator("article.refund").filter({hasText:"Competing browser refund "+winner});await winningRequest.getByRole("button",{name:"Withdraw",exact:true}).click();
    await winningRequest.getByText("Request withdrawn.",{exact:true}).waitFor();
    if(losing===page)await losing.keyboard.press("Escape");
   }finally{await rivalContext.close();}

   await page.getByRole("combobox",{name:"Workspace",exact:true}).selectOption({label:"Cedar Workshop"});await page.getByText("Workshop apron",{exact:false}).first().waitFor();expect(await page.getByText("Field bag",{exact:false}).count()).toBe(0);expect(await page.getByRole("button",{name:"+ New order"}).count()).toBe(0);
   await page.screenshot({path:"test-results/integrated/review/tenant-switch-viewer.png",fullPage:true});
   await page.getByRole("button",{name:"Sign out",exact:true}).click();await page.getByRole("link",{name:"Choose local test identity"}).waitFor();
   await operator.close();await finance.close();
  }finally{
   await browser?.close();if(process.exitCode===null){process.kill("SIGTERM");await new Promise<void>(resolve=>{process.once("exit",()=>resolve());setTimeout(()=>{if(process.exitCode===null)process.kill("SIGKILL");resolve();},5000).unref();});}
  }
 },90000);
});
