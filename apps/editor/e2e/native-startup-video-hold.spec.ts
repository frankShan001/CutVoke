import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { createRequire } from "node:module";
const { verifyNativePreview } = createRequire(import.meta.url)("../../../tools/verify/verify_native_preview.cjs");

async function fixture(request: APIRequestContext,color=0,muted=false) {
  const seed = await (await request.get("/api/v1/projects/e2e-fixture")).json();
  const id = "startup-anchor-"+crypto.randomUUID();
  const create = await request.post("/api/v1/projects", {data:{projectId:id,name:id,width:160,height:90,fps:15}});
  expect(create.ok(),await create.text()).toBeTruthy();
  const command = async (type:string,payload:object) => {
    const p = await (await request.get("/api/v1/projects/"+id)).json();
    const r = await request.post("/api/v1/projects/"+id+"/commands",{data:{type,payload,expectedRevision:p.revision,commandId:crypto.randomUUID()}});
    expect(r.ok(),await r.text()).toBeTruthy();
  };
  await command("clip.insert",{clipId:"shot",trackId:"video",createTrackKind:"video",sourcePath:seed.sequence.tracks[0].clips[color].assetRef.sourcePath,timelineStart:{num:0,den:1},timelineEnd:{num:3,den:1}});
  if(muted) await command("track.update",{trackId:"video",muted:true});
  return id;
}
async function installHold(page:Page, delay:number|null) {
  await page.addInitScript(delay => {
    const w = window as any;
    w.__cutvokeNativeStartupDiagnostics = true;
    const held = {requested:0,held:0,released:0,audios:[] as HTMLAudioElement[],snapshots:[] as object[],clock:[] as object[]};
    w.__startupHoldTest = held;
    window.addEventListener("cutvoke:transport-clock",e => {
      if(held.clock.length<512) held.clock.push((e as CustomEvent).detail);
    });
    const gate = new Promise<void>(resolve => {w.__releaseStartupHold=resolve;});
    window.Audio = new Proxy(window.Audio,{construct(target,args) {
      const element = Reflect.construct(target,args) as HTMLAudioElement;
      const play=element.play.bind(element);
      element.play=async () => {
        held.requested++;const first=held.requested===1;
        await play(); // Actual media, only the first successful acknowledgment is held.
        if(!first) return;
        held.held++;
        const sample=()=>{const v=document.querySelector<HTMLVideoElement>("video.player__video");
          if(v) held.snapshots.push({paused:v.paused,time:v.currentTime,ready:v.readyState,
            startup:w.__cutvokeNativeStartupEvidence?.(),audioMuted:element.muted});};
        sample();
        if(delay!==null) setTimeout(()=>{sample();w.__releaseStartupHold();},delay);
        await gate;held.released++;
      };
      held.audios.push(element);
      return element;
    }});
  },delay);
}
async function open(page:Page,id:string) {
  await page.goto("/");
  await page.getByRole("button",{name:"打开工程 "+id,exact:true}).click();
  await expect(page.getByRole("heading",{name:"时间线",exact:true})).toBeVisible();
  await expect(page.locator("video.player__video")).toBeVisible({timeout:30_000});
  await expect.poll(()=>page.locator("video.player__video").evaluate(v=>(v as HTMLVideoElement).readyState),{timeout:15_000}).toBeGreaterThanOrEqual(2);
}
const ruler=(page:Page)=>page.getByRole("slider",{name:"时间线播放头",exact:true});
const video=(page:Page)=>page.locator("video.player__video");
const state=(page:Page)=>page.evaluate(()=> {
  const w=window as any,p=w.__startupHoldTest;
  return {requested:p.requested,held:p.held,released:p.released,
    snapshots:p.snapshots,startup:w.__cutvokeNativeStartupEvidence?.(),
    voices:p.audios.map((a:HTMLAudioElement)=>({paused:a.paused,muted:a.muted,time:a.currentTime}))};
});
async function playPending(page:Page) {
  await expect(page.getByTestId("live-audio-meter")).toHaveAttribute("data-ready","true",{timeout:20_000});
  await ruler(page).focus();await page.keyboard.press("Space");
  await expect.poll(async()=> (await state(page)).held,{intervals:[10,20]}).toBe(1);
  const pending=await state(page);
  expect(pending.released).toBe(0);
  expect(pending.startup.events.every((e:any)=>!["timeout","committed"].includes(e.reason))).toBe(true);
  expect(pending.voices.some((v:any)=>!v.paused&&v.muted)).toBe(true);
  expect(pending.snapshots[0]).toMatchObject({paused:true,audioMuted:true});
  expect(pending.snapshots[0].time).toBeLessThan(.035);
}
async function released(page:Page) {
  await page.evaluate(()=>(window as any).__releaseStartupHold());
  await expect.poll(async()=> (await state(page)).released).toBe(1);
}
async function assertStablePaused(page:Page,at:number) {
  await expect(page.getByRole("button",{name:"播放",exact:true})).toBeVisible();
  // Future render turns after the delayed acknowledgment may not revive playback.
  await expect.poll(()=>video(page).evaluate(v=>(v as HTMLVideoElement).paused)).toBe(true);
  const samples=await page.evaluate(async()=>{
    const w=window as any;const out=[];
    for(let i=0;i<8;i++){await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
      const v=document.querySelector<HTMLVideoElement>("video.player__video");
      out.push({paused:v?.paused,time:Number(document.querySelector(".timeline-ruler")?.getAttribute("aria-valuenow")),
        voices:w.__startupHoldTest.audios.every((a:HTMLAudioElement)=>a.paused)});}
    return out;
  });
  for(const s of samples){expect(s.paused).toBe(true);expect(s.voices).toBe(true);expect(s.time).toBe(at);}
}
async function blockPrepared(page:Page,id:string){await page.route("**/projects/"+id+"/preview-jobs",route=>route.fulfill({status:404,json:{}}));}

for(const timeout of [false,true]) {
  test(timeout?"native startup timeout releases only the still-requested current decoded source":"ready native startup keeps decoded video at the selected anchor until commit",async({page,request})=>{
    test.setTimeout(85_000);
    const id=await fixture(request);const authoritative=await(await request.get("/api/v1/projects/"+id)).json();
    await blockPrepared(page,id);await installHold(page,timeout?2800:400);await open(page,id);
    await expect(page.getByTestId("live-audio-meter")).toHaveAttribute("data-ready","true",{timeout:20_000});
    const traces:any[]=[];
    const samples=await verifyNativePreview(page,expect,{cycles:1,timeout:20_000,traceSeekWrites:true,onDiagnostic:(x:any)=>traces.push(x)});
    expect(samples[0].mediaTime).toBeGreaterThan(.25);expect(samples[0].energy).toBeGreaterThan(0);
    const current=await state(page);
    expect(current.held).toBe(1);expect(current.snapshots[0]).toMatchObject({paused:true,audioMuted:true});
    expect(current.snapshots[0].time).toBeLessThan(.035);
    expect(current.snapshots[0].ready).toBeGreaterThanOrEqual(2);
    expect(traces[0].seekCoverage.status).toBe("observed");
    expect(traces[0].seekWrites.filter((s:any)=>s.active&&s.evidence?.playing===true&&s.evidence?.audioActive===false&&s.evidence?.nativeAudioReady===true&&s.time>.03&&s.requestedTime===0&&["audio-tick","seeked"].includes(s.caller))).toHaveLength(0);
    if(timeout){
      expect(current.startup.events.some((e:any)=>e.reason==="timeout")).toBe(true);
      expect(current.startup.events.every((e:any)=>e.reason!=="committed")).toBe(true);
      await released(page);
      await expect.poll(async()=> (await state(page)).voices.every((a:any)=>a.paused)).toBe(true);
    }else{
      expect(current.released).toBe(1);expect(current.snapshots).toHaveLength(2);
      for(const sample of current.snapshots){expect(sample).toMatchObject({paused:true,audioMuted:true});expect(sample.time).toBeLessThan(.035);}
      expect(current.startup.events.some((e:any)=>e.reason==="committed")).toBe(true);
      expect(current.startup.events.every((e:any)=>e.reason!=="timeout")).toBe(true);
    }
    expect(await(await request.get("/api/v1/projects/"+id)).json()).toEqual(authoritative);
  });
}

test("video without a native mixer continues playing its decoded frames",async({page,request})=>{
  test.setTimeout(70_000);
  const id=await fixture(request,0,true);
  await blockPrepared(page,id);await installHold(page,400);await open(page,id);
  await expect(page.getByTestId("live-audio-meter")).toHaveAttribute("data-ready","false");
  const samples=await verifyNativePreview(page,expect,{cycles:1,timeout:20_000});
  expect(samples[0].mediaTime).toBeGreaterThan(.25);expect(samples[0].energy).toBeGreaterThan(0);
  expect((await state(page)).requested).toBe(0);
});

test("double Space cancels a held native play without resuming the video",async({page,request})=>{
  test.setTimeout(75_000);
  const id=await fixture(request);
  await blockPrepared(page,id);await installHold(page,null);await open(page,id);
  try {
    await playPending(page);
    await page.keyboard.press("Space");
    await expect(page.getByRole("button",{name:"播放",exact:true})).toBeVisible();
  } finally {await released(page);}
  await assertStablePaused(page,0);
});

test("explicit keyboard seek replaces the native startup anchor rather than replaying the old one",async({page,request})=>{
  test.setTimeout(75_000);
  const id=await fixture(request);
  await blockPrepared(page,id);await installHold(page,null);await open(page,id);
  try {
    await playPending(page);
    await ruler(page).press("PageUp"); // ten real 15fps frames from the zero anchor
    await expect.poll(async()=>Number(await ruler(page).getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(.65);
    await expect.poll(async()=> (await state(page)).startup.events.some((e:any)=>e.attempt>=2&&e.reason==="committed"),{timeout:10_000}).toBe(true);
  } finally {await released(page);}
  await expect.poll(()=>video(page).evaluate(v=>(v as HTMLVideoElement).currentTime)).toBeGreaterThan(.6);
  await expect.poll(async()=>Number(await ruler(page).getAttribute("aria-valuenow"))).toBeGreaterThan(.65);
  await page.getByRole("button",{name:"暂停",exact:true}).click();
  const evidence=await state(page);
  expect(evidence.startup.events.some((e:any)=>e.attempt===1&&e.reason==="superseded")).toBe(true);
  expect(evidence.startup.events.every((e:any)=>!(e.attempt===1&&e.reason==="committed"))).toBe(true);
});

test("switching projects cancels the prior held play and displays the new paused source",async({page,request})=>{
  test.setTimeout(90_000);
  const a=await fixture(request,0),b=await fixture(request,1);
  await blockPrepared(page,a);await blockPrepared(page,b);await installHold(page,null);await open(page,a);
  try {
    await playPending(page);
    await page.getByRole("button",{name:"返回工程列表"}).click();
    await page.getByRole("button",{name:"打开工程 "+b,exact:true}).click();
    await expect(page.getByRole("heading",{name:"时间线",exact:true})).toBeVisible();
  }finally{await released(page);}
  await expect(video(page)).toBeVisible({timeout:30_000});
  await expect.poll(()=>video(page).evaluate(v=>(v as HTMLVideoElement).readyState),{timeout:15_000}).toBeGreaterThanOrEqual(2);
  await assertStablePaused(page,0);
  const pixel=await video(page).evaluate(v=>{
    const canvas=document.createElement("canvas");canvas.width=1;canvas.height=1;
    const c=canvas.getContext("2d")!;c.drawImage(v as HTMLVideoElement,0,0,1,1);
    return [...c.getImageData(0,0,1,1).data];
  });
  expect(pixel[1]).toBeGreaterThan(90);expect(pixel[0]).toBeLessThan(30);expect(pixel[2]).toBeLessThan(30);
});
