import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

test("late native failure cannot replay the ended composed preview window", async ({ page, request }) => {
  test.setTimeout(60_000);
  const id = "ended-native-" + crypto.randomUUID(), endpoint = "/api/v1/projects/" + id;
  const created = await request.post("/api/v1/projects", {data:{projectId:id,name:id,width:160,height:90,fps:15}});
  expect(created.ok(), await created.text()).toBeTruthy();
  const media = test.info().outputPath("two-colors.mp4");
  execFileSync("ffmpeg", ["-v","error","-nostdin","-y","-f","lavfi","-i","color=c=red:s=160x90:r=15:d=2",
    "-f","lavfi","-i","color=c=lime:s=160x90:r=15:d=3","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=5",
    "-filter_complex","[0:v][1:v]concat=n=2:v=1:a=0[v]","-map","[v]","-map","2:a","-c:v","libx264","-pix_fmt","yuv420p","-threads","2","-c:a","aac","-shortest",media]);
  const upload = await request.post("/api/v1/assets?name=two-colors.mp4&projectId="+id,{headers:{"Content-Type":"application/octet-stream"},data:readFileSync(media)});
  expect(upload.ok(),await upload.text()).toBeTruthy(); const asset=await upload.json();
  const beforeInsert=await (await request.get(endpoint)).json();
  const inserted=await request.post(endpoint+"/commands",{data:{type:"clip.insert",commandId:crypto.randomUUID(),expectedRevision:beforeInsert.revision,
    payload:{clipId:"one",trackId:"v",createTrackKind:"video",sourcePath:asset.path,assetId:asset.assetId,timelineStart:{num:0,den:1},timelineEnd:{num:5,den:1}}}});
  expect(inserted.ok(),await inserted.text()).toBeTruthy();
  const before = await (await request.get(endpoint)).json();
  // Use actual two-second fallback windows rather than continuous media.
  await page.route("**/projects/"+id+"/preview-jobs",route=>route.fulfill({status:404,json:{}}));
  // Real decoder fault witness: model a preview packet extent shorter than its
  // authoritative window. The subsequent window remains the actual server output.
  const short = test.info().outputPath("slightly-short-window.mp4");
  execFileSync("ffmpeg", ["-v","error","-nostdin","-y","-i",media,"-t","1.50","-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac","-movflags","+faststart",short]);
  await page.route(url=>url.pathname===endpoint+"/preview-window"&&url.searchParams.get("index")==="0",
    route=>route.fulfill({status:200,contentType:"video/mp4",body:readFileSync(short)}));
  await page.addInitScript(()=>{
    const w=window as any, voices:HTMLAudioElement[]=[];
    w.__voices=voices;w.__clock=null;w.__trace=[];w.__cutvokeAudioClockResetEvidence=true;
    window.Audio = new Proxy(window.Audio,{construct(target,args){const a=Reflect.construct(target,args) as HTMLAudioElement;voices.push(a);return a;}});
    window.addEventListener("cutvoke:transport-clock",e=>{w.__clock=(e as CustomEvent).detail;});
    window.addEventListener("cutvoke:audio-clock-reset",e=>{w.__trace.push({event:"reset",...(e as CustomEvent).detail});});
  });
  await page.goto("/");
  await page.getByRole("button",{name:"打开工程 "+id,exact:true}).click();
  const video=page.locator("video.player__video");
  const meter=page.getByTestId("live-audio-meter");
  await expect(video).toHaveAttribute("data-preview-source",/index=0/,{timeout:25_000});
  await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.readyState)).toBe(4);
  await expect(meter).toHaveAttribute("data-ready","true");
  await video.evaluate(v=>{
    const w=window as any;
    w.__ended=null;w.__restarts=0;
    v.addEventListener("play",()=>{if(w.__ended)w.__restarts++;});
    v.addEventListener("ended",event=>{
      const voice=w.__voices.find((a:HTMLAudioElement)=>!a.paused&&!a.muted);
      const sample={trusted:event.isTrusted,ended:v.ended,time:v.currentTime,duration:v.duration,source:v.dataset.previewSource,
        clock:w.__clock?.time,playing:w.__clock?.playing,ui:document.querySelector('.player__play')?.getAttribute('aria-label'),
        voice:!!voice,videoMuted:v.muted,pcm:Number(document.querySelector('[data-testid=live-audio-meter]')?.getAttribute('data-rms'))};
      w.__ended=sample;
      // Fault injection only: emulate native decoder failing just AFTER the real
      // ended event. Do not mock the composed video, its clock, or its end.
      if (voice) voice.dispatchEvent(new Event("error"));
      w.__trace.push({event:"ended",...sample});
    },{once:true});
  });
  await page.getByRole("button",{name:"播放",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>{const w=window as any;return Number(w.__clock?.time||0)})).toBeGreaterThan(.5);
  await expect.poll(()=>page.evaluate(()=>Boolean((window as any).__ended)),{timeout:5000}).toBe(true);
  const ended=await page.evaluate(()=>(window as any).__ended);
  await test.info().attach("ended-native-handoff-event", {body:JSON.stringify(ended),contentType:"application/json"});
  expect(ended).toMatchObject({trusted:true,ended:true,voice:true,videoMuted:true,playing:true});
  expect(ended.clock).toBeLessThan(2);
  expect(ended.pcm).toBeGreaterThan(.01);
  const after=await page.evaluate(async()=>{
    const w=window as any, samples=[];
    for(let i=0;i<24;i++){
      await new Promise(r=>setTimeout(r,100));
      const v=document.querySelector("video.player__video") as HTMLVideoElement|null;
      let pixel=null;if(v&&v.readyState>=2){const c=document.createElement("canvas");c.width=c.height=1;
        const ctx=c.getContext("2d")!;ctx.drawImage(v,0,0,1,1);pixel=Array.from(ctx.getImageData(0,0,1,1).data);}
      samples.push({time:Number(document.querySelector(".timeline-ruler")?.getAttribute("aria-valuenow")),clock:w.__clock,
        local:v?.currentTime,source:v?.dataset.previewSource,paused:v?.paused,ended:v?.ended,muted:v?.muted,ready:v?.readyState,pixel});
    }
    return {samples,trace:w.__trace,restarts:w.__restarts};
  });
  await test.info().attach("ended-native-handoff-cursors", {body:JSON.stringify(after),contentType:"application/json"});
  expect(Math.min(...after.samples.map(x=>x.time))).toBeGreaterThanOrEqual(ended.clock-.25);
  expect(after.restarts).toBe(0);
  // Reaching the new video is separate from the no-rewind invariant above.
  // Allow its real FFmpeg window to decode even on a contended runner.
  if (!after.samples.some(x=>x.time>2.25&&x.source?.includes("index=1")&&x.pixel&&x.pixel[1]>200&&x.pixel[0]<40)) await expect.poll(()=>page.evaluate(()=>{
    const v=document.querySelector("video.player__video") as HTMLVideoElement|null;
    if(!v || v.readyState<2 || !v.dataset.previewSource?.includes("index=1"))return false;
    const c=document.createElement("canvas");c.width=c.height=1;
    const ctx=c.getContext("2d")!;ctx.drawImage(v,0,0,1,1);
    const [red,green]=ctx.getImageData(0,0,1,1).data;
    return Number(document.querySelector(".timeline-ruler")?.getAttribute("aria-valuenow"))>2.25&&green>200&&red<40;
  }),{timeout:8_000}).toBe(true);
  expect((await (await request.get(endpoint)).json()).revision).toBe(before.revision);
});
