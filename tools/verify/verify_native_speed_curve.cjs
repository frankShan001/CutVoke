// Verify an audible non-flat speed curve through the shipped editor's export.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

async function verifyNativeSpeedCurve({ origin, ffmpeg, ffprobe, out, env }) {
  const run = (binary, args) => execFileSync(binary, args, { env, timeout: 45_000 });
  const probe = run(ffmpeg, ["-hide_banner", "-h", "filter=rubberband"]).toString();
  assert.match(probe, /rubberband AVOptions/, "The bundled FFmpeg must supply Rubber Band");
  const projectId = "native-audible-curve-" + crypto.randomUUID().slice(0, 8);
  const fps = 15, rate = 48000;
  const source = path.join(out, projectId + ".mp4");
  const base = origin + "/api/v1/";
  async function api(route, body) {
    const r = await fetch(base + route, {
      ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const result = await r.json();
    assert.ok(r.ok, JSON.stringify(result));
    return result;
  }
  run(ffmpeg, ["-v", "error", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=black:s=160x90:r=15:d=6,geq=lum=40+2*N:cb=128:cr=128",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", source]);
  await api("projects", { projectId, name: projectId, width: 160, height: 90, fps });
  const q = "projects/" + projectId;
  const post = await fetch(base + "assets?" + new URLSearchParams({ projectId, name: path.basename(source) }), {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: fs.readFileSync(source),
    signal: AbortSignal.timeout(30_000),
  });
  const asset = await post.json();
  assert.ok(post.ok, JSON.stringify(asset));
  const edit = async (type, payload) => api(q + "/commands", {
    type, payload, expectedRevision: (await api(q)).revision, commandId: crypto.randomUUID(),
    actor: { kind: "human", id: "native-speed-curve-acceptance" },
  });
  await edit("clip.insert", {
    trackId: "video", clipId: "ramp", createTrackKind: "video", assetId: asset.assetId, sourcePath: asset.path,
    timelineStart: { num: "0", den: "1" }, timelineEnd: { num: "6", den: "1" },
  });
  await edit("clip.speed", {
    clipId: "ramp", preservePitch: true, curve: { points: [
      { at: 0, speed: 1 }, { at: 0.25, speed: 1 }, { at: 0.5, speed: 2 }, { at: 1, speed: 2 },
    ] },
  });
  const saved = (await api(q)).sequence.tracks[0].clips[0];
  assert.equal(saved.preservePitch, true);
  assert.ok(saved.speedCurve, "The stored edit must be a speed curve, not constant speed");
  const directory = await api(q + "/directory");
  const output = path.join(directory.exportDirectory, "audible-curve-range.mp4");
  // On the 15 fps grid, this window spans 45 frames and includes 1x, ramp, and 2x.
  const range = { start: 0.4, end: 3.4 };
  const job = await api(q + "/exports", { outPath: output, quality: "medium", range, overwrite: false });
  const deadline = Date.now() + 90_000;
  let state;
  do {
    state = await api("jobs/" + job.jobId);
    if (state.status === "succeeded") break;
    assert.ok(["queued", "running"].includes(state.status), JSON.stringify(state));
    await new Promise(resolve => setTimeout(resolve, 350));
  } while (Date.now() < deadline);
  assert.equal(state.status, "succeeded", JSON.stringify(state));
  const meta = JSON.parse(run(ffprobe, ["-v", "error", "-show_streams", "-of", "json", output]).toString());
  const audio = meta.streams.find(x => x.codec_type === "audio");
  const video = meta.streams.find(x => x.codec_type === "video");
  assert.equal(video?.codec_name, "h264");
  assert.equal(audio?.codec_name, "aac");
  assert.equal(video.r_frame_rate, "15/1");
  assert.ok(Math.abs(Number(video.duration) - 3) < .002 && Math.abs(Number(audio.duration) - 3) < .002);
  const pixels = run(ffmpeg, ["-v", "error", "-nostdin", "-i", output, "-map", "0:v:0",
    "-vf", "crop=2:2:0:0", "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
  assert.equal(pixels.length, 45 * 4);
  const sample = frame => pixels[4 * frame];
  const earlyGain = sample(12) - sample(3), lateGain = sample(44) - sample(35);
  assert.ok(earlyGain > 13 && lateGain > earlyGain * 1.55, JSON.stringify({ earlyGain, lateGain }));
  const pcm = run(ffmpeg, ["-v", "error", "-nostdin", "-i", output, "-map", "0:a:0", "-ac", "1",
    "-ar", String(rate), "-f", "s16le", "-"]);
  assert.ok(pcm.length >= 3 * rate * 2 && pcm.length <= (3 * rate + 1024) * 2);
  const sound = [0.2, 1.35, 2.63].map(at => {
    const start = Math.round(at * rate), count = Math.round(.18 * rate);
    let last = 0, crossings = 0, power = 0;
    for (let i = start; i < start + count; i++) {
      const value = pcm.readInt16LE(2 * i);
      if (last <= 0 && value > 0) crossings++;
      last = value;
      power += value * value;
    }
    const hz = crossings * rate / count, rms = Math.sqrt(power / count);
    assert.ok(Math.abs(hz - 440) < 23 && rms > 500, JSON.stringify({ at, hz, rms }));
    return { at, hz, rms };
  });
  const result = { projectId, range, decodedFrames: 45, decodedSamples: pcm.length / 2, earlyGain, lateGain, sound };
  fs.writeFileSync(path.join(out, "speed-curve-verification.json"), JSON.stringify(result, null, 2));
  return result;
}
module.exports = { verifyNativeSpeedCurve };
