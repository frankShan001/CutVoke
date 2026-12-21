import { expect, test } from "@playwright/test";

// Same pattern as the detector's synthetic 120 BPM unit test, with no
// microphone permission, codec download or external media.
function clickTrack(): Buffer {
  const rate = 44100, samples = 8 * rate, bytes = samples * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF"); wav.writeUInt32LE(bytes + 36, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(bytes, 40);
  for (let beat = 0; beat < 15; beat++) {
    const start = Math.round((.2 + beat * .5) * rate);
    for (let i = start; i < start + 600; i++) wav.writeInt16LE(25000, 44 + i * 2);
  }
  return wav;
}
const r = (num: number, den = 1) => ({ num: String(num), den: String(den) });
type Time = ReturnType<typeof r>;

for (const fps of [30, 29.97]) {
  test("audio analysis re-marks only the current beat after a move (" + fps + " fps)", async ({ page, request }) => {
    const id = "beat-workbench-" + crypto.randomUUID();
    const url = "/api/v1/projects/" + id;
    const get = async () => (await request.get(url)).json();
    const edit = async (type: string, payload: object) => {
      const res = await request.post(url + "/commands", { data: { type, payload,
        commandId: crypto.randomUUID(), expectedRevision: (await get()).revision } });
      expect(res.ok(), await res.text()).toBeTruthy();
    };
    expect((await request.post("/api/v1/projects", { data: { projectId: id, name: id, width: 320, height: 180, fps } })).status()).toBe(201);
    const uploaded = await request.post("/api/v1/assets", { params: { projectId: id, name: "clicks.wav" },
      headers: { "Content-Type": "application/octet-stream" }, data: clickTrack() });
    expect(uploaded.ok(), await uploaded.text()).toBeTruthy();
    await edit("clip.insert", { trackId: "rhythm", createTrackKind: "audio", clipId: "click", assetId: (await uploaded.json()).assetId,
      timelineStart: r(5), timelineEnd: r(9), sourceStart: r(1, 5) });
    const rate = fps === 30 ? r(30) : r(30000, 1001);
    expect((await get()).sequence.fps).toEqual(rate);

    await page.goto("/");
    await page.getByRole("button", { name: "打开工程 " + id, exact: true }).click();
    await page.getByRole("tab", { name: "音频分析", exact: true }).click();
    await page.getByRole("combobox", { name: "选择音频源" }).selectOption({ index: 1 });
    const analysis = page.waitForResponse(res => new URL(res.url()).pathname === "/api/v1/audio/analyze");
    await page.getByRole("button", { name: "分析音频", exact: true }).click();
    const analyzed = await analysis;
    expect(analyzed.ok(), await analyzed.text()).toBeTruthy();
    const { beats } = await analyzed.json() as { beats: number[] };
    expect(beats[1]).toBeGreaterThan(.67);
    expect(beats[1]).toBeLessThan(.73);
    const beforeTime = 5 + beats[1] - .2, movedTime = beforeTime + 1;
    const represented = (time: number) => {
      const frame = Math.round(time * Number(rate.num) / Number(rate.den));
      return r(frame * Number(rate.den), Number(rate.num)); // intentionally unreduced
    };
    const legacy = "mk_beat_click_" + Math.round(beats[1] * 1000);

    const beatsMenu = page.getByRole("combobox", { name: "选择节拍" });
    await expect(beatsMenu.locator("option").filter({ hasText: /^第 2 拍/ })).toHaveCount(1);
    await beatsMenu.selectOption({ label: "第 2 拍 · 时间线 " + beforeTime.toFixed(3) + " 秒" });
    const mark = page.getByRole("button", { name: "标记所选节拍", exact: true });
    await expect(mark).toBeEnabled();
    const seek = async (expected: number) => {
      await expect(beatsMenu.locator("option:checked")).toHaveText("第 2 拍 · 时间线 " + expected.toFixed(3) + " 秒");
      await page.getByRole("button", { name: "定位到所选节拍", exact: true }).click();
      await expect.poll(async () => Math.abs(Number(await page.getByRole("slider", { name: "时间线播放头", exact: true })
        .getAttribute("aria-valuenow")) - expected)).toBeLessThan(.002);
    };
    await edit("marker.add", { markerId: legacy, name: "legacy beat", time: represented(beforeTime) });
    await edit("marker.add", { markerId: "manual", name: "manual", time: represented(movedTime) });
    const original = (await get()).sequence.markers as { id: string; time: Time }[];
    await expect(mark).toHaveText("已标记");
    await expect(mark).toBeDisabled();
    await seek(beforeTime);

    // Deliberately use the ordinary server command, not ripple/attached move;
    // it moves exactly 1s regardless of UI zoom or fractional frame rate.
    await edit("clip.move", { clipId: "click", timelineStart: r(6) });
    await seek(movedTime);
    expect((await get()).sequence.markers).toEqual(original);
    await expect(mark).toHaveText("标记到时间线", { timeout: 2500 });
    await expect(mark).toBeEnabled();

    const revision = Number((await get()).revision);
    const markerCreates: unknown[] = [];
    page.on("request", req => {
      if (req.method() === "POST" && new URL(req.url()).pathname === url + "/commands"
          && req.postDataJSON()?.type === "marker.add") markerCreates.push(req.postDataJSON());
    });
    await mark.dblclick();
    await expect(mark).toHaveText("已标记");
    await expect(mark).toBeDisabled();
    const marked = await get();
    expect(Number(marked.revision)).toBe(revision + 1);
    expect(markerCreates).toHaveLength(1);
    expect(marked.sequence.markers.slice(0, -1)).toEqual(original);
    const added = marked.sequence.markers.at(-1);
    expect(added.id).toMatch(new RegExp("^" + legacy + "_at_"));
    expect(added.time).toEqual(original.find(marker => marker.id === "manual")?.time);

    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await expect(mark).toHaveText("标记到时间线");
    const undone = await get();
    expect(Number(undone.revision)).toBe(revision + 2);
    expect(undone.sequence.markers).toEqual(original);
    expect(undone.sequence.tracks[0].clips[0].timelineStart).toEqual(r(6));
    await seek(movedTime);
  });
}
