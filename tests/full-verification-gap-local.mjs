import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { createServer } from "vite";
import { runtime } from "./apps-script-runtime.mjs";
import { deviceId, fakeDeviceToken, fakeWebsitePassword, telemetry } from "./fixtures.mjs";

const server=await createServer({server:{port:0,host:"127.0.0.1",open:false}});
await server.listen();
let browser;
const endpoint="https://script.google.com/macros/s/full_verification_fixture/exec";
const origin="http://127.0.0.1:"+server.httpServer.address().port;
const pageUrl=origin+server.config.base;
let now=Date.now()-12;
const cloud=runtime({clock:()=>now});
const states={...telemetry(now),alarm_active:false,seq:40};
cloud.props.set("VERIFICATION_SPREADSHEET_ID",cloud.props.get("SPREADSHEET_ID"));
cloud.props.set("COMMAND_CONTROL_ENABLED","true");
cloud.context.setupEEEM12();
const token=fakeDeviceToken(), device={command_protocol_version:1,device_id:deviceId,device_token:token,
    boot_id:states.boot_id,connection_id:"fixture-two-tabs"};
let sequence=0;
const poll=()=>cloud.post({...device,action:"device-command-poll",poll_seq:sequence++,timestamp_ms:now,state:states});
const traffic=[], sessions=new Map(), external=[];
try {
  for(const [i,age] of [2500000000,500000000,65000000,20000000,1800000,300000,1000].entries()){
    const sample=telemetry(now-age,{boot_id:"boot-history",seq:i+1,do_mg_l:4+i*0.3});
    const response=cloud.sensor("fixture-history-"+i,sample);
    assert.equal(response.ok,true, "seed " + i + " failed: " + response.error);
  }
  const sample=telemetry(now,{seq:40});
  assert.equal(cloud.sensor("fixture-current",sample).ok,true);
  assert.equal(poll().ok,true);
  browser=await chromium.launch({executablePath:process.env.EEEM12_BROWSER_EXE});
  const context=await browser.newContext({serviceWorkers:"block"});
  await context.routeWebSocket(/.*/,s=>{
    const url=new URL(s.url());
    if(url.protocol==="ws:" && url.host===new URL(origin).host && url.searchParams.has("token")) {
      s.connectToServer();
      return;
    }
    external.push("websocket");s.close();
  });
  await context.route(/.*/, async route=>{
    const incoming=route.request();
    const url=new URL(incoming.url());
    if(url.origin===origin && url.pathname.endsWith("/config.json"))
      return route.fulfill({json:{appsScriptUrl:endpoint,deviceId}});
    if(url.origin===origin) return route.continue();
    const headers={"access-control-allow-origin":"*"};
    if(url.href===endpoint+"?action=production-scope")
      return route.fulfill({headers,json:{ok:true,transport:"https-telemetry",protocol_version:1,environment:"production",
        spreadsheet_sha256:"5ffe3e7ce24eee392528db5786546be25f76bbc4fb6b3aeb4717fbf12019a207",production_revision:"eeem11-production-1"}});
    if(url.href!==endpoint){ external.push(url.host); return route.abort("blockedbyclient"); }
    const body=incoming.postDataJSON(), reply=cloud.post(body), page=incoming.frame().page();
    if(body.action==="login" && reply.ok===true) sessions.set(page,reply.session_token);
    traffic.push({page,action:body.action,status:reply.command?.status,error:reply.error,id:reply.command?.command_id});
    return route.fulfill({headers,json:reply});
  });
  async function login(page) {
    await page.goto(pageUrl);
    await page.getByLabel("Password",{exact:true}).fill(fakeWebsitePassword());
    await page.getByRole("button",{name:"Login",exact:true}).click();
    await expect(page.locator("#status")).toContainText("Live");
  }
  const a=await context.newPage();
  await a.bringToFront(); await login(a);
  for(const [label,seconds] of [["1H",3600],["12H",43200],["1D",86400],["7D",604800],["30D",2592000],["Live",600]]){
    const button=a.getByRole("button",{name:label,exact:true});
    const wait=a.waitForResponse(r=>r.url()===endpoint && r.request().method()==="POST" &&
      r.request().postDataJSON().action==="history" && r.request().postDataJSON().seconds===seconds);
    await button.click();
    const result=await (await wait).json();
    assert.equal(result.ok,true);
    assert.ok(result.points.length>=2 && result.points.length<=480);
    assert.ok(result.points.every(x=>x.time>=result.end_ms-1000*seconds && x.time<=result.end_ms));
    await expect(button).toHaveAttribute("aria-pressed","true");
    await expect(a.locator("#series")).toHaveAttribute("d",/L/);
    console.log("PASS built Website chart",label,result.points.length);
  }
  now=Date.now()-12;
  assert.equal(poll().ok,true);
  const b=await context.newPage();
  await b.bringToFront(); await login(b);
  assert.ok(sessions.get(a) && sessions.get(b) && sessions.get(a)!==sessions.get(b));
  await a.bringToFront();
  await expect(a.locator("#hz")).toHaveText(/50/);
  await a.locator("#hz").click();
  await expect.poll(()=>traffic.find(x=>x.page===a && x.action==="command-submit")?.status).toBe("queued");
  const command=traffic.find(x=>x.page===a && x.action==="command-submit");
  await expect(a.locator("#hz")).toHaveText(/50/);
  await b.bringToFront(); await b.locator("#mode").click();
  await expect(b.locator("#status")).toContainText("Another command is pending");
  assert.equal(traffic.find(x=>x.page===b && x.action==="command-submit")?.error,"COMMAND_BUSY");
  assert.equal(cloud.post({action:"command-status",command_protocol_version:1,device_id:deviceId,
    command_id:command.id,session_token:sessions.get(b)}).command,null);
  now=Date.now()-12; assert.equal(poll().command.command_id,command.id);
  states.freq_select=60;
  assert.equal(cloud.post({...device,action:"device-command-ack",command_id:command.id,status:"applied",
    timestamp_ms:now,executed_at_ms:now,state:states}).status,"applied");
  await a.bringToFront();
  await expect(a.locator("#status")).toContainText("confirmed by ESP32 state readback");
  await expect(a.locator("#hz")).toHaveText(/60/);
  await b.bringToFront(); await b.getByRole("button",{name:"Logout",exact:true}).click();
  await expect(b.locator("#login")).toBeVisible();
  assert.equal(cloud.post({action:"latest",session_token:sessions.get(b)}).error,"SESSION_INVALID");
  assert.equal(cloud.post({action:"latest",session_token:sessions.get(a)}).ok,true);
  console.log("PASS two tabs: independent sessions, conflicting command serialized, owner-only status, authoritative readback, isolated logout");
  now=Date.now()-10;
  states.seq=41; states.timestamp_ms=now; states.do_mg_l=null; states.alarm_active=true;
  assert.equal(cloud.sensor("fixture-null-sensor",telemetry(now,{seq:41,do_mg_l:null,freq_select:60})).ok,true);
  assert.equal(cloud.post({action:"device-alarm",device_token:token,record_id:"fixture-disconnected",
    data:{protocol_version:1,device_id:deviceId,boot_id:states.boot_id,timestamp_ms:now,alarm_code:"SENSOR_DISCONNECT",message:"Sensor disconnected",active:true}}).ok,true);
  cloud.context.CacheService.getScriptCache().remove("eeem12-v1-alarms-"+Math.floor(now/30000));
  assert.equal(poll().ok,true);
  await a.bringToFront(); await login(a);
  await expect(a.locator("#do")).toHaveValue("");
  await a.locator("#alarms summary").click();
  await expect(a.locator("#alarm-list")).toContainText("SENSOR_DISCONNECT");
  const before=traffic.filter(x=>x.action==="command-submit").length;
  const submitted=a.waitForResponse(r=>r.url()===endpoint && r.request().method()==="POST" && r.request().postDataJSON().action==="command-submit");
  await a.locator("#system").click();
  assert.equal((await (await submitted).json()).command.status,"queued");
  const start=poll().command;
  assert.equal(start.field,"system_enabled");
  assert.equal(start.value,true);
  assert.equal(cloud.post({...device,action:"device-command-ack",command_id:start.command_id,status:"rejected",
    reason:"ALARM_ACTIVE",timestamp_ms:now,executed_at_ms:now,state:states}).status,"rejected");
  await expect(a.locator("#status")).toContainText("(ALARM_ACTIVE)");
  await expect(a.locator("#system")).toHaveText("OFF");
  assert.equal(traffic.filter(x=>x.action==="command-submit").length,before+1);
  assert.equal(poll().command,null);
  assert.deepEqual(external,[]);
  console.log("PASS missing DO renders unknown; START reaches controller and displays rejected ACK; no external network egress");
} catch(e) { console.error(String(e)); process.exitCode=1; }
finally { if(browser) await browser.close(); await server.close(); }
